// main/page_manager.js — Multi-tab page lifecycle manager v2
// One Electron process, one WS server, multiple tabs.
// Agent routes via tab ID. Tab 0 is default.
import { ipcMain, nativeImage, webContents, app } from 'electron';
import { createView, attach, detach, raise, isAttached } from './view_layer.js';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from '../shared/config.js';
import identityUtil from '../shared/browser_identity.cjs';
import acceptCh from '../shared/accept_ch.cjs';
// 身份池：partition 由名字纯函数推导（见 shared/profile.cjs 顶部）。
import profileUtil from '../shared/profile.cjs';
import axExtractor from './axExtractor.js';
// 纯树变换：合并帧门、AX Map diff。唯一 source of truth 在 shared 模块；
// 此文件直接 import，不再经由 axExtractor 转发。
import { mergeFrameTrees, diffLite, pruneInteractiveTree } from '../shared/tree_observation_ops.js';
import { NetworkMonitor, MAX_POST_DATA_SIZE } from './network_monitor.js';
import { CanvasMonitor, isCanvasHookEnabled } from './canvas_monitor.js';
import canvasGeometry from '../shared/canvas_geometry.cjs';
import strokeGeometry from '../shared/stroke_geometry.cjs';
import { buildCanvasHookSource } from './canvas_hook_source.js';
// window.open("") + location 赋值模式的兼容垫片（主 world 源码，见文件头注释）
import { pickOpenedTab, openedTabGraceMs } from '../shared/opened_tab.js';
// 动作回执自带的"页面到底动没动"三态，以及 ref 过期诊断（两个纯函数模块）。
import { withEffectState, isTargetMiss as isTargetMissError } from '../shared/effect_state.js';
// 语义级 fill：按字段名定位 + 三步编排（纯逻辑，依赖注入，可真执行单测）。
import fillEngine from '../shared/fill.cjs';
// 前后快照探针：动作返回 success 只证明"命令发出去了"，不证明"页面接住了"。
// 后者必须由掌握渲染进程的一侧给出（见 shared/page_probe.js 顶部事故说明）。
import pageProbe from '../shared/page_probe.js';
// 浏览器级对话框（alert / confirm / prompt / beforeunload）的策略。它们是
// Electron 画的原生 sheet，不在 DOM、不在 AX 树，而且**打开期间渲染器被阻塞**，
// 所以必须由主进程通过 CDP Page.handleJavaScriptDialog 应答 —— 见该模块头部说明。
import dialogPolicy from '../shared/dialog_policy.cjs';
// "你点的是容器"诊断：容器节点的 label 是从子孙文字拼出来的，点它往往什么都不发生。
// 见 shared/wrapper_hint.js 顶部（2026-10-25 知乎私信活动链接事故）。
import { wrapperHintExpr, wrapperHintText } from '../shared/wrapper_hint.js';
// 默认读法（DOM extractor）的"哪个 editable 才是正文"索引。AX 路径在
// normalizeAxTree 里已经自带，这条补的是默认路径 —— 见文件内注释。
import editorsProbe from '../shared/editors_probe.js';
import { newTracker, noteTree, diagnoseMissingRef } from '../shared/ref_epoch.js';
import pageObservation from '../shared/page_observation.cjs';
// "这一页到底画出来没有"的判定口径（纯函数）。此前没有任何检测覆盖"加载成功但
// 屏幕纯白"这一类 —— 见 shared/blank_page.cjs 顶部（2026-10-25 用户报百度白屏）。
import blankPage from '../shared/blank_page.cjs';
// "这个视图还能不能碰"的唯一判定口径（纯函数）。webContents 在
// close/destroy 后会变 undefined，裸写 .isDestroyed() 会击穿主进程 ——
// 见 shared/view_liveness.cjs 顶部（2026-10-30 白屏事故的 22 次崩溃）。
// .cjs 用默认导入（全项目约定，且 tests/test_imports.js 的静态分析只认 ESM export）。
import viewLiveness from '../shared/view_liveness.cjs';
import ipcGuard from '../shared/ipc_guard.cjs';
// ER-013 测试故障注入闸门：三重 env 门（NODE_ENV=test + 总闸 + 具体故障名），
// 判定逻辑只在 shared/test_faults.cjs 一处。生产/日常运行恒为关闭。
import testFaults from '../shared/test_faults.cjs';
// ER-008/P3：context.sources 三处 schema 的唯一构造器（纯函数，只 build 不 assign）。
import contextSources from '../shared/context_sources.cjs';
import treeFocus from '../shared/tree_focus.cjs';
import uploadGuard from '../shared/upload_guard.cjs';
import evalRoute from '../shared/eval_route.cjs';
const { isAlive, liveness } = viewLiveness;
const { acceptResult, eventFromTab } = ipcGuard;
// "关掉一个 tab 时哪些 per-tab 容器必须跟着消失"的唯一清单（纯函数）。
// 为什么是表而不是逐行 delete：这类清理历史上漏过两轮（Bug 5 补了 4 个字段，
// 2026-10-30 评估又查出 3 个漏网）。清单数据化 + 完整性闸门单测之后，
// "新增一个 per-tab Map 忘了清"会变成构建失败而不是半年后的一次泄漏。
// 见 shared/tab_state.cjs 顶部与 docs/AUDIT-2026-10-30.md P1-2。
import tabState from '../shared/tab_state.cjs';
import { diffValues, previewOf, safeByteLength, DEFAULT_SNAPSHOT_JS, DIFF_MAX_ENTRIES, evictOldest } from './snapshot_diff.js';
import { withDeadline, actionDeadlineMs } from '../shared/deadline.js';
import { DownloadMonitor } from './download_monitor.js';
// 「这条主框架响应该显示还是该下载」的判据与接线（见 shared/media_doc.cjs 顶部：
// 2026-10-27 用户报"点证书下载 → 卡在正在打开… + 一坨 png URL"）。
import mediaDoc from '../shared/media_doc.cjs';
import { MediaInline } from './media_inline.js';
// 默认目标标签页的判据（explicit > session > active > first）与"新标签页要不要
// 切到人眼前"的策略。见 shared/tab_route.cjs 顶部（多 agent 并用的三条事故）。
import tabRoute, { shouldShowChildTab } from '../shared/tab_route.cjs';
import tabGroup from '../shared/tab_group.cjs';
import tabActivation from '../shared/tab_activation.cjs';
import placeholder from '../shared/placeholder.cjs';
import { probeCapabilities } from './capability_probe.js';
import { buildAppModelSource, summarize as summarizeAppModel } from './app_model_source.js';
import valueContract from '../shared/value_contract.cjs';
// 输入成功与否的判定口径（纯函数，独立模块便于单测）。详见文件内注释：
// 富文本编辑器会把一个语义换行渲染成一串 \n，逐字比对会把成功的输入误判成失败。
import { normalizeInputText, skeletalInputText } from '../shared/input_verify.js';
// 截图参数规范化（纯函数）：坏参数在入口就给可读错误，不拖到 CDP 层。
import screenshotOpts from '../shared/screenshot_opts.cjs';
// window.open 的窗口特性 → 视图几何（纯函数）：站点请求的 420×520 浮层不该长成整号标签页。
import popupGeometry from '../shared/popup_geometry.cjs';
// 谁的声音能出喇叭（纯函数）：音频没有 z 序，agent 在后台开的页会一路响到人看不见它。
import tabAudio from '../shared/tab_audio.cjs';
// 这一页收不收得到 CDP 受信输入（纯函数）：hidden 文档会被 Chromium 直接丢弃模拟输入，
// 而回执过去照样写 success:true。判据见文件顶部那段实测。
import inputRouting from '../shared/input_routing.cjs';
// 跨进程子帧（OOPIF）判定与自动路由回执（纯函数）：默认读法检测到不可读
// 子帧时自己补一次 AX 读取，调用方无需知道 ax:true 的存在。
import frameProbe from '../shared/frame_probe.cjs';
// 子帧内容读取器（在帧内执行）。选择器/上限/覆盖率口径全在那个文件里，
// 这里只负责把它喂进去 —— 采集规则不该散落在 page_manager 的字符串里。
// classifyFrameDto（纯函数）：executeJavaScript 回值的分类器，ER-007 冻结契约
// —— 每种回值落到唯一结局，映射精确、没有"或"。
import { buildFrameReadSource, classifyFrameDto } from '../shared/frame_read_source.js';
// 文字覆盖率（纯函数）：树里的正文字数 / 页面上看得见的字数。"读到了"必须
// 是能算出来的结论，见 shared/doc_coverage.js 顶部的事故说明。
import docCoverage from '../shared/doc_coverage.js';
// ui.act target 形状体检（纯函数）：传了可见文字而不是 data-ai-id 时，
// 入口就给可操作的错误，而不是等到选择器查空才说 "Target not found"。
import refGuard from '../shared/ref_guard.cjs';
// 错误日志：导航失败（界面会显示错误页）必须落盘 —— load_failed 只是内存里的
// 一次广播，进程一退出就再也查不到"哪个 tab、哪个网址、什么错误码"。
import { recordError, flightBegin, flightEnd } from './error_log.js';
// navigate 的完成信号（commit | domcontentloaded | load）：默认不再是 load ——
// SPA 永不 fire load，把它当完成信号等于把"页面可用"报成"超时"。
import navWait from '../shared/nav_wait.cjs';
// 穿透影子根的 ref 查找（纯字符串构造，见 shared/find_ref.cjs 顶部注释）
import findRefUtil from '../shared/find_ref.cjs';
// 真正的焦点元素（穿透 shadow root）。`document.activeElement` 在 Web Component
// 里只到宿主为止，用它做输入校验会读到空串，把"已打进去"报成"没打进去"。
import deepActiveUtil from '../shared/deep_active.cjs';
// 悬停前后语义树的差异（ui.peek）。数据源是 DOM 语义树而不是 AX 树，理由与两条
// 实测证据都写在 shared/tree_diff.cjs 顶部。
import treeDiff from '../shared/tree_diff.cjs';
// 按键派发计划（纯函数）：rawKeyDown 不产生 keypress，Enter 的默认动作会落空。
import keyDispatchUtil from '../shared/key_dispatch.cjs';
// 命中探测（穿透影子根）。`document.elementFromPoint` 不跨 shadow boundary，
// 对影子内部的元素恒返回宿主 —— 于是"点击前证明坐标会落在目标上"这道校验
// 恒为假，点击只能降级成非受信的 el.click()。详见 shared/hit_point.cjs 顶部。
import hitPointUtil from '../shared/hit_point.cjs';

const { expandValueFetchTree } = valueContract;
const deepActiveExpr = deepActiveUtil.deepActiveExpr;
const keyDispatchPlan = keyDispatchUtil.keyDispatchPlan;
const { hitTestResultExpr, hitInfoExpr, deepHitExpr } = hitPointUtil;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ER-007：整个帧阶段（DOM 与 AX 两条读法）共享的**唯一**顺序预算。
// _readOopifFrames 是它唯一的持有者 —— 每个帧的 content/context 调用各自
// withDeadline(剩余预算)，整个循环不再有外层整体超时（外层超时会丢掉已
// 完成的帧结果，见 _autoMergeOpaqueFrames 顶注）。无 per-frame 上限是冻结
// 的取舍：第一个挂死的帧可能吃光 15s，后续帧如实报 not_attempted。
const FRAME_STAGE_BUDGET_MS = 15000;

// ===========================================================================
// ER-008 — context provenance / failure / modal semantics（冻结契约）
// ===========================================================================
//
// PageManager 是公开 context.sources 的**唯一**拥有者和写入者。preload 桥只
// 产出一个内部 IPC-only 的 __read_observation DTO（tree/dom_context 两个采集
// 结局），PageManager 消费它、在回给调用方之前剥掉 DTO、材料化唯一的公开
// sources 对象。任何其它层都不许写 sources。
//
// 来源字段集是**精确**的（观察集，不是合并贡献集）：
//   - fields / stats_fields 描述"这个来源成功观察到了哪些字段"，complete 时
//     全列（包括成功观察到 null/[] 的字段），失败/超时/未请求时为空。
//   - merged_fields / merged_stats_fields 只列**实际拷贝**进 AX 上下文的
//     八个 fill 键 / 九个数值统计，DOM-only、context-only、补全未完成时为空。
// 来源字段集 / 合并填充键的唯一来源是 shared/context_sources.cjs —— schema
// 构造器与这些列表必须同源，否则"造对象"和"声明观察集"两处会各自漂移。
// 只有 PageManager 自己真正要遍历的两张表在这里取；其余字段集由构造器独占。
const DOM_STATS_FIELDS = contextSources.DOM_STATS_FIELDS;
const MERGE_FILL_KEYS = contextSources.MERGE_FILL_KEYS;
// 覆盖率分母只认这四个数值输入；缺一个就是输入未观察到，绝不补 0。
const COVERAGE_INPUT_KEYS = ['text_chars', 'same_origin_chars', 'shadow_chars', 'canvases'];
// ER-008-CORRECTION-01 P2-2：严格「观察到的有限数字」判定。Number(null)、
// Number('')、Number([]) 都折算成 0 —— 那是把"没量到"伪装成"量到了零"。
// 真实数字 0 永远有效；null/字符串/数组/布尔/NaN/Infinity 一律是未知。
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
// 三个新 unmeasurable 原因只允许这三条**固定**字面量 hint（不许拼页面文本/
// 异常消息；既有 canvas hint 不受影响，仍由 doc_coverage 产出）。
const UNMEASURABLE_HINTS = {
  tree_unavailable: 'Tree observation is unavailable; page coverage cannot be measured.',
  dom_context_unavailable: 'DOM context observation is unavailable; page coverage cannot be measured.',
  coverage_stats_missing: 'One or more required coverage inputs were not observed.',
};
const AX_SOURCE_STATUSES = { COMPLETE: 'complete', FAILED: 'failed', TIMED_OUT: 'timed_out', NOT_REQUESTED: 'not_requested' };

// 穿透影子根的 ref 查找（返回自包含 JS 表达式，可原地替换 document.querySelector）。
// 实现与理由见 src/shared/find_ref.cjs —— 那里的注释解释了为什么查询必须穿 shadow
// boundary，以及为什么返回"表达式字符串"而不是"运行时函数"。
const findRefExpr = findRefUtil.findRefExpr;
const findDescExpr = findRefUtil.findDescExpr;
// ER-010B Phase A：目标感知快路径的共享探针（提案 §4；与 findRefExpr 同一套解析器，
// 参数契约一致 —— 传 JSON.stringify(id) 表达式，页内恰好执行一次，返回纯 DTO）。
const probeRefExpr = findRefUtil.probeRefExpr;

// ER-010B §3A.2：唯一允许写 `entry.acked` 的托管域集合。第一片只有 'Page' ——
// 它的 enable 回执是 Ready 判定的一部分；legacy 域（Network/Runtime/Accessibility/DOM）
// 的成败记账保持旧语义，从不进 acked。
const ACK_MANAGED_DOMAINS = new Set(['Page']);
// ER-010B §3：第一片有资格进快路径的动作（upload 明确排除；get_value / focus /
// drag / wheel / press / URL-click 各回各的既有路径）。
const FAST_PATH_ACTIONS = new Set(['click', 'hover', 'type', 'setContent', 'clear', 'paste']);


// canvas 绘制调用记录：**默认关闭**（它替换页面可见的原生 getContext）。
// 开启方式见 canvas_monitor.isCanvasHookEnabled；单页临时开启用 ui.canvas_configure。
const CANVAS_BRIDGE_KEY = '__aiCanvasBridge';

// 网络抓包默认开：只在有订阅时才启用会导致首屏/导航阶段的请求全丢（POST body、
// 请求头都拿不到）。关闭开关：AI_BROWSER_NETWORK_CAPTURE=0。
const NETWORK_CAPTURE_DEFAULT = !(process.env.AI_BROWSER_NETWORK_CAPTURE === '0' || process.env.AI_BROWSER_NETWORK_CAPTURE === 'false');

// 风控墙的 URL 形状（验证码 / 反爬拦截 / "网络环境异常"）。命中就把**现场**记下来。
// 为什么要有这个：2026-11-06 用四种姿势在百度上都没能复现用户报的"经常弹验证码"
// （深链 4 发、表单键入 3 发、空 profile、真实 profile 各 1 发，全 0）。没有那一发
// 就没法谈判据 —— 那就让它自己把现场留下，别再猜。
// https 打不开时值得"降级成 http 再试一次"的**连接层**错误。
// 不含 DNS（-105 ERR_NAME_NOT_RESOLVED）：域名都解析不出来，换 http 也一样；
// 更不含证书类（-2xx）：那可能是中间人，停下来比降级安全。
//   -7 ERR_TIMED_OUT / -100 CONNECTION_CLOSED / -101 CONNECTION_RESET
//   -102 CONNECTION_REFUSED / -104 CONNECTION_FAILED / -107 SSL_PROTOCOL_ERROR
//   -109 ADDRESS_UNREACHABLE / -118 CONNECTION_TIMED_OUT
const HTTP_FALLBACK_CODES = new Set([-7, -100, -101, -102, -104, -107, -109, -118]);

const CAPTCHA_WALL_RE = /wappass\.baidu\.com|antispider|\/captcha|captcha\.|verify\.baidu\.com|\/sorry\/|challenge-platform/i;
// 我们自己加载的错误页（file://…/renderer/error_page.html?url=…&code=…）。
// 它只是展示层的临时文档，不该被当成"一个可返回的页面"。
const ERROR_PAGE_RE = /\/renderer\/error_page\.html/;

// 一个组"没人用"多久之后可以被另一个进程收养（见 ensureGroup）。
//
// 为什么需要这段时间：WS 断线重连是毫秒级的，但重连用的是**同一个 key**，
// 走的是直接命中那条路，压根不需要收养。这里防的是另一种情况 ——
// A 的进程刚死、B 的进程恰好在同一瞬间起来，别让 B 把 A 的组（连同页）抢走。
// 200ms 足够覆盖"同一个连接断开又连上"，又短于任何进程冷启动（node 起一个
// MCP server 要 300ms+），所以不会挡住真正的"我回来了"。
const GROUP_ADOPT_IDLE_MS = 200;

// Chromium transient user activation lasts 5 seconds and is consumed by
// window.open(). Keep the one-popup guard scoped to that activation, not forever
// until the next mouseDown (which would also suppress unrelated later popups).
const WINDOW_OPEN_GESTURE_TTL_MS = 5000;

// 具名按键 → CDP Input.dispatchKeyEvent 参数。agent 用自然名字（'Delete'、
// 'Escape'、'ArrowRight'、'a'）而不是让人去查 Windows 虚拟键码。
// vk 用 Windows 虚拟键码（Chromium 在 macOS 上也按它解释）。
const NAMED_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  NumpadEnter: { key: 'Enter', code: 'NumpadEnter', vk: 13 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Esc: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Minus: { key: '-', code: 'Minus', vk: 189 },
  Equal: { key: '=', code: 'Equal', vk: 187 },
  '0': { key: '0', code: 'Digit0', vk: 48 },
  '1': { key: '1', code: 'Digit1', vk: 49 },
  '2': { key: '2', code: 'Digit2', vk: 50 },
  '3': { key: '3', code: 'Digit3', vk: 51 },
  '4': { key: '4', code: 'Digit4', vk: 52 },
  '5': { key: '5', code: 'Digit5', vk: 53 },
  '6': { key: '6', code: 'Digit6', vk: 54 },
  '7': { key: '7', code: 'Digit7', vk: 55 },
  '8': { key: '8', code: 'Digit8', vk: 56 },
  '9': { key: '9', code: 'Digit9', vk: 57 },
};

// 修饰键 → CDP modifiers 位掩码（Alt=1, Ctrl=2, Meta=4, Shift=8）。
function modifierMask(modifiers) {
  let m = 0;
  for (const k of modifiers || []) {
    const s = String(k).toLowerCase();
    if (s === 'alt' || s === 'option') m |= 1;
    else if (s === 'control' || s === 'ctrl') m |= 2;
    else if (s === 'meta' || s === 'cmd' || s === 'command') m |= 4;
    else if (s === 'shift') m |= 8;
  }
  return m;
}

/**
 * 解析一个按键名到 _cdpKey 需要的参数。支持具名键、单字符（字母/数字/符号）、
 * 以及 'Shift+Delete' / 'Meta+a' / 'Control+ArrowRight' 这类组合写法。
 * 返回 null 表示没有可靠的物理键表示；文本输入层改走 CDP insertText。
 */
const US_SYMBOL_KEYS = Object.freeze({
  ' ': ['Space', 32, 0], '!': ['Digit1', 49, 8], '@': ['Digit2', 50, 8], '#': ['Digit3', 51, 8],
  '$': ['Digit4', 52, 8], '%': ['Digit5', 53, 8], '^': ['Digit6', 54, 8],
  '&': ['Digit7', 55, 8], '*': ['Digit8', 56, 8], '(': ['Digit9', 57, 8],
  ')': ['Digit0', 48, 8], '_': ['Minus', 189, 8], '+': ['Equal', 187, 8],
  '{': ['BracketLeft', 219, 8], '}': ['BracketRight', 221, 8], '|': ['Backslash', 220, 8],
  ':': ['Semicolon', 186, 8], '\"': ['Quote', 222, 8], '<': ['Comma', 188, 8],
  '>': ['Period', 190, 8], '?': ['Slash', 191, 8], '~': ['Backquote', 192, 8],
  '`': ['Backquote', 192, 0], '[': ['BracketLeft', 219, 0], ']': ['BracketRight', 221, 0],
  '\\': ['Backslash', 220, 0], ';': ['Semicolon', 186, 0], ',': ['Comma', 188, 0],
  '/': ['Slash', 191, 0], '.': ['Period', 190, 0], '-': ['Minus', 189, 0],
  '=': ['Equal', 187, 0], "'": ['Quote', 222, 0],
});

function keySpec(name, extraModifiers) {
  const raw = String(name == null ? '' : name);
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
  const baseName = parts.length ? parts[parts.length - 1] : raw;
  const combos = parts.slice(0, -1);
  let mod = modifierMask([...(extraModifiers || []), ...combos]);

  let spec = NAMED_KEYS[baseName] || null;
  if (!spec && /^[a-zA-Z]$/.test(baseName)) {
    const up = baseName.toUpperCase();
    // key 用调用方给的大小写（'a' → 'a'），code 永远指物理键（'KeyA'）。
    // 曾经写成 `key: baseName !== up ? up : baseName` —— 对任何小写字母
    // baseName 都 !== 其大写，于是 'a' 被发成 'A'，页面 keydown 里读到的全是大写。
    spec = { key: baseName, code: 'Key' + up, vk: up.charCodeAt(0) };
    if (baseName === up) mod |= 8; // 大写字母本身意味着 Shift 按下
  }
  if (!spec && Object.prototype.hasOwnProperty.call(US_SYMBOL_KEYS, baseName)) {
    const [code, vk, symbolModifiers] = US_SYMBOL_KEYS[baseName];
    spec = { key: baseName, code, vk };
    mod |= symbolModifiers;
  }
  if (!spec) return null;
  // 真实浏览器在 Shift 按下时，字母键报的是大写 key。对齐它，否则页面里的
  // 快捷键判断（e.key === 'A'）会失灵。
  let key = spec.key;
  if ((mod & 8) && /^[a-z]$/.test(key)) key = key.toUpperCase();
  return { ...spec, key, mod };
}

class PageManager {
  constructor(browserWindow) {
    this.window = browserWindow;
    // preload 的路径**必须在这里有默认值**：index.js 也会赋值（同一个路径），
    // 但此前只有它赋值 —— 换个入口（单测、脚本、未来的新窗口）就 `undefined`，
    // 而 `preload: undefined` 不报任何错，只表现为"页面读不到树、全超时"。
    this._preloadPath = path.join(__dirname, '../preload/bridge.cjs');
    this.tabs = new Map();       // tabId -> WebContentsView
    // 身份池（由 index.js 注入）。没有它时（单测/非 Electron 环境）所有页
    // 仍然走 config.viewPartition —— 与 2.8.3 完全一致。
    this._pool = null;
    // 无痕组的分组序号（人每点一次「+无痕」加一）。它只用于标签栏上的编号，
    // 与 agent 的 _groupSeq 分开：两者混用会让 agent 的编号突然跳几十号。
    this._privateSeq = 0;
    this._hookedSessions = new Set();
    this._clientHintAdded = 0;
    this._clientHintBridge = false;
    this.activeTab = null;
    // 浏览器壳只通过这两个窄回调订阅可见交互；PageManager 不依赖标签栏视图。
    this.onPageFocus = null;
    this.onTabCreated = null;
    // 挡在"后台标签页"和"活动标签页"之间的不透明背板（index.js 注入）。
    // 为什么必须有：所有标签页视图都挂在同一块 bounds 上、靠 z 序决定谁可见。
    // 导航刚开始时活动视图可能一帧都不给，合成器就拿**它下面那张视图**的像素
    // 来填 —— 用户看到的是"地址已经是 toutiao，画面还是上一页百度"。
    // 把一层白板固定在活动页紧下方，"谁可见"就只有一个真相：activeTab。
    this._backdrop = null;
    // 人点「+」/关掉最后一页时补出来的那一页开在哪（index.js 注入 START_URL）。
    // 为什么放在这里而不是把 START_URL 传进 closeTab：closeTab 会被 agent、
    // 淘汰、窗口收尾很多条路调用，只有"补一页"这一个动作需要它。
    this.homeUrl = null;
    // 整组关闭时的批处理标记（>0 表示正在批量关页）：逐页落位没有意义，
    // 由 closeGroup 在关完之后统一落位。
    this._batchClosing = 0;
    // 退出流程（close()）之后不许再补页 —— 那会在拆窗口的过程中开一个新 WebContents。
    this._closed = false;
    // 启动时那一个标签页。它存在的唯一用途是判断"人眼前这一页是不是还没人动过"：
    // 是的话，agent 开的第一个标签页可以直接顶上去（否则用户会盯着百度首页，
    // 以为 agent 什么都没干）。见 shared/tab_route.cjs 的 shouldShowNewTab。
    this.startupTab = null;
    this.tabCounter = 0;
    // 窗口首次显示时的那一刻状态（tab / body_len / ready_state）。
    // 白屏类缺陷的根因是"窗口显示了但渲染器还没画出第一帧"，而这只能从窗口侧
    // 观测 —— WS 端口在 createWindow 中途就开了，比 showInitialWindow 早。
    // 由 index.js 的 showInitialWindow 填写，ui.window_shown 读取。
    this.windowShownAt = null;
    this.subscriptions = new Map();
    this._pendingRequests = new Map();
    this._requestId = 0;
    this._wsClients = new Map();
    // sessionId -> tabId：**这个连接自己的工作标签页**。
    //
    // 为什么必须有（2026-10-27 多 agent 并用）：默认目标以前是全局 activeTab，
    // 也就是"人眼看的那一页"。多个 agent 同时干活时它立刻崩掉 —— A 开一个标签页，
    // 所有人的默认目标都变成它；B 说"点提交"，点在 A 的页面上。判据与优先级见
    // shared/tab_route.cjs（explicit > session > active > first）。
    this._sessionTab = new Map();
    // tabId -> 正在发起的导航 URL。地址栏在加载窗口期应显示 pending URL，
    // 而不是 wc.getURL() 返回的旧 URL（2026-11-01 修"输入 github.com 跳回 baidu"）。
    this._pendingNavUrl = new Map();
    // tabId -> URL whose first main-document navigation has not committed yet.
    // Electron reports a direct attachment download through will-download instead
    // of committing that document; this marker lets us replace only that new tab.
    this._initialNavigationTabs = new Map();
    // ---- 标签页归属（人的一组，每个 agent 一组）----
    //
    // 为什么需要它：会话级目标解决了"动作落在哪一页"，但标签条上仍然是一锅粥 ——
    // 人看不出哪些页是自己的、哪些是哪个 agent 的；也没有任何东西**约束** agent
    // 开页面的数量，一个跑长任务的 agent 能悄悄开二十个，内存被无声吃掉。
    // 归属同时承担三件事：标签栏怎么归拢、上限算谁的、人点开 agent 的页只是"看"。
    this._tabGroup = new Map();     // tabId -> groupId
    this._groups = new Map();       // groupId -> { id, kind, label, color, limit, createdAt, sessions }
    // sessionId -> groupId。连接断开时要回它所属的组里销号（见 unregisterClient）。
    // 组是**可以被多条连接共用**的：同一个 agent 进程重连、或同时开了两个通道。
    this._sessionGroup = new Map();
    // groupKey（一个**进程**的身份）-> groupId。
    // 有了它，同一个进程断线重连还能找回自己那一组；进程换了 key 就用下面的 scope 认亲。
    this._keyToGroup = new Map();
    // groupId -> { seq, color, label, at }：组的"身份证"缓存。
    // 组因为没页被删掉之后，同一个身份再回来还是原来的编号和颜色 ——
    // 否则过一会儿再看，同一个 agent 会变成 "Agent 37" → "Agent 41"，人以为多了两个组。
    this._groupIdent = new Map();
    this._tabUsedAt = new Map();    // tabId -> 最后一次被导航/动作的时间（LRU 淘汰用）
    this._groupSeq = 0;             // 组编号（Agent 1 / Agent 2 …）
    this.evictions = [];            // 被上限挤掉的标签页（最多 20 条，ui.list_tabs 回采后清空）
    this._openedTabs = new Map();   // sourceTabId -> { id, url } (new tab opened by window.open)
    // 用户手势账本：tabId -> { epoch, used }。
    // 每来一个 mouseDown 就 epoch+1（一次点击 = 一个 epoch）；handler 打开一页时把
    // used 记成当前 epoch，同一个 epoch 里的第二次打开就被丢掉 —— 这是内核
    // "一次用手势只消费一次打开"的语义，见 handler 处的说明。
    this._gesture = new Map();
    // tabId -> 请求来的弹窗矩形（视图坐标系，已经夹进可用区）。
    // 有这条 = 这一页是**浮层**（站点写了 width/height），布局、几何审计、白屏自检
    // 都要按它自己的矩形判，不能拿整号内容区当"应该占满的地方"—— 那是"弹窗被纠正成
    // 整屏"的成因。清理走 shared/tab_state.cjs 的 PER_TAB。
    this._popupRects = new Map();
    // 这一页当前**被我们按住**声音的集合。用 Set 而不是 Map 是为了把"默认状态"
    // 表示成"不在集合里"：setAudioMuted 每次都会走一遍 native audio 层，切一次标签页
    // 给所有页各设一遍是纯浪费，而"没被按住"根本不需要记。判据在 shared/tab_audio.cjs。
    // 清理走 shared/tab_state.cjs 的 PER_TAB。
    this._mutedTabs = new Set();
    // tabId -> 这一页有还没提交的内容（填了一半的表单 / 写了一半的私信）。
    // 存在的理由：**淘汰是整页关掉**，比 Chrome 的 discard 更狠 —— discard 至少留着
    // 表单，我们一关就全没。所以 Chrome"不许丢弃"清单里能落到本项目的几条都要落到这里。
    // 为什么用主进程记账而不是问页面：本架构里人只能在他看得见的那一页打字，而那一页
    // 正是 activeTab（已经排除）；剩下会留草稿的只有走 ui.act 的 agent，一条不漏。
    // 清理走 shared/tab_state.cjs 的 PER_TAB。
    this._tabHasDraft = new Map();
    // tabId -> 'pending' | 'loading' | 'ready' | 'blank'：这个 tab 现在处于导航的
    // 哪一步。存在的理由：新 tab 在占位页（原先是纯白 about:blank）停留时，
    // 光看 URL 分不清"正在加载"和"卡住了/开错了"。listTabs 把它报出去，
    // agent 才知道该等而不是该重试。
    this._tabNavState = new Map();
    // tabId -> 最近一次被处理掉的 JS 对话框：{type, message, accept, promptText,
    // auto, at}。回执里带上它，agent 才知道"刚才那个动作中间弹了个确认框，
    // 我替你按了确定"—— 否则它会以为点击之后什么都没发生。
    this._lastDialog = new Map();
    // 已经**确认装上**对话框盯梢（Page.enable 有回执）的 tab —— 见 _armDialogWatch：
    // 发出去 ≠ 装上了，只有回执成功才记账，否则这条 tab 永远没有第二次机会。
    // ER-010B §3A.4(d)：从 Set(tabId) 升级为 Map(tabId -> {wc, wcId, entry, hooked}) ——
    // 盯梢记录按 webContents 对象绑定，旧 wc 的记录绝不能授权新 wc（tab_state.cjs 的
    // clearPerTab 只调 .delete(tabId)，Map 语义兼容，登记表无需改动）。
    this._dialogWatched = new Map();
    // 正在补装 Page.enable 的 tab（同一时刻一条 tab 只发一次，避免导航连发时排队一堆）
    // ER-010B §3A.4(c)：从 Set(tabId) 升级为 Map(tabId -> arming record)；record 里带
    // {wc, wcId, entry, promise, resolve}，让并发调用共享同一份 promise 与同一条预算。
    this._dialogWatchArming = new Map();
    // tabId -> 当前**仍然打开**的对话框（manual 策略下会长期存在）
    this._openDialogs = new Map();
    this._axDiffCache = new Map();  // tabId -> lite interactive snapshot (get_tree {mode:'diff'})
    this._observationStates = new Map(); // tabId -> exact-WebContents Observation + bounded Change Journal
    // ER-008：frame_coverage 私有 sidecar。按 **_readOopifFrames 返回的那个确切
    // result 对象**（引用相等）登记 {known, text_chars} 聚合 —— 冻结契约不许改
    // result 的形状（frames/ledger/enumeration_status/frames_enumerated 四键不变），
    // 也不许把聚合写进 ledger 或公开的 context.frame_hints，所以只能挂在对象
    // 身份上。没登记过的 result（注入的 mock、逃逸的致命异常）一律查不到 →
    // 按未知处理，绝不把 frames=[] 当成"零帧"。
    this._frameCoverageByResult = new WeakMap();
    // 重绘计数：soft = 只 invalidate；hard = 额外 1px 微调（会重排两次，肉眼可见）。
    // 默认档：窗口 show/restore/focus 走 soft，导航完成/切 tab 干脆不重绘；
    // 只有 AI_BROWSER_HOT_REPAINT=hard 才把后两者变成 hard（判据见 _hotRepaintHard）。
    this._repaintCount = 0;
    this._hardRepaintCount = 0;
    // === 白屏自检（paint audit）===
    // tabId -> {verdict, blank, white_ratio, unique, action, at, url}：最近一次自检的结论。
    // 为什么必须有它：白屏是唯一一种"所有事件都成功、DOM 也正常、但用户看到的是空"的
    // 失败形态，没有观测就只能靠人截图喊"白的"。有了它，list_tabs / paint_check
    // 能把"这一页画出来了没有"当成一个可查询的事实。
    this._paintState = new Map();
    // tabId -> 本轮已经执行过几步补救（0=还没救过）。一有新的导航就清零，
    // 所以"救不动"不会变成跨页面的永久状态。
    this._paintSteps = new Map();
    this._paintTimers = new Map();  // tabId -> 排队中的自检（合并 dom-ready/finish-load 的连发）
    // tabId -> 正在跑的那一轮自检的 Promise。并发调用共享同一个 Promise，
    // 而不是"发现有人在跑就返回 null"（那会让调用方拿到一个空结论）。
    this._paintAuditInflight = new Map();
    // 白屏自检的总开关。默认开；关掉它的唯一场景是"我要精确测量导航时延"。
    this._paintAuditEnabled = process.env.AI_BROWSER_PAINT_AUDIT !== '0';
    // 自己发起的 reload（自救用）。用它区分"这次 did-finish-load 是我们的补救"
    // 还是"用户/页面自己导航了"—— 前者必须保留补救步数，否则会无限重载。
    this._paintSelfReload = new Set();
    // tabId -> 上次因渲染进程崩溃而重载的时刻（见 _attachCrashRecovery 的 15s 上限）
    this._crashReloadAt = new Map();
    // 最近几秒的渲染进程退出记录（判"是不是级联"用，见 _noteRenderDeath）。
    // 不是 per-tab 状态：只保留一个时间窗，不按键清理，所以不进 PER_TAB。
    this._renderDeaths = [];
    this._cascadeTimer = null;
    this._snapshots = new Map();    // snapshotId -> { tabId, js, value, at }（ui.snapshot 存基线）
    this._snapshotSeq = 0;
    // tabId -> 上一次主框架导航的 URL。只为"撞上验证码墙时把上一页记下来"存在：
    // 判据必须拿这一发对差（从哪来的、前面发了什么），只记一个验证页 URL 等于没记。
    this._lastMainUrl = new Map();
    // tabId -> Set<url>：这个 tab 上"刚加载失败过"的地址。返回时要跳过它们，
    // 否则会落回那条打不开的条目 → 重新请求 → 又失败（见 did-fail-load 与 back()）。
    this._failedNav = new Map();
    // https → http 降级记账：tab → 已经降级过的 https 地址集合。
    // 只为"一个地址只降一次"，不加这个就会在 http 也失败时反复来回。
    this._httpFallbackTried = new Map();
    this.networkMonitor = new NetworkMonitor({}, { captureEnabled: NETWORK_CAPTURE_DEFAULT });
    this.canvasMonitor = new CanvasMonitor();
    this._canvasBindings = new Map(); // bindingName -> tabId（hook 回传时据此归 tab）
    // 下载：此前 src/ 里没有任何 will-download 处理器，Electron 默认**取消**下载 ——
    // agent 点"导出 CSV"拿到 success，然后什么都没有，连错误都没有。
    let systemDownloadsDir = null;
    try { systemDownloadsDir = app.getPath('downloads'); } catch {}
    this.onDownloadChange = null;
    this.downloadMonitor = new DownloadMonitor(null, {
      defaultDir: systemDownloadsDir || path.join(config.userDataDir, 'downloads'),
      // PageManager 单测用 fake app 和隔离文件系统；真实下载历史只在正式应用进程落盘。
      persist: process.env.NODE_ENV !== 'test',
      resolveWebContents: (wcId) => {
        try { return webContents.fromId(wcId); } catch (_) { return null; }
      },
      broadcast: (type, data) => this._broadcast(type, data),
      onChange: (change) => this._onDownloadChanged(change),
      // 下载一开始就要接手"为它而开的那个标签页"，等 done 再处理的话，
      // 用户会先盯着「正在打开…」看几秒（大文件是几分钟）—— 那正是要消灭的症状。
      onStart: (rec, tabId) => this._onDownloadStarted(rec, tabId),
    });
    this.downloadMonitor._resolveTab = (wc) => this._tabIdOfWebContents(wc);
    // 可渲染的主框架文档（图片/音视频/PDF）即使服务端挂了 attachment，也按内容
    // 类型显示，而不是丢进下载目录 —— 判据与理由见 shared/media_doc.cjs。
    this.mediaInline = new MediaInline({
      enabled: process.env.AI_BROWSER_MEDIA_INLINE !== '0',
      resolveTab: (wcId) => {
        try { return this._tabIdOfWebContents(webContents.fromId(wcId)); } catch (_) { return undefined; }
      },
      onMedia: (rec) => this._broadcast('media_doc', rec),
      onSubframeAttachment: (details) => this.downloadMonitor.handleSubframeAttachment(details),
    });
    this._setupPermissions();
    this._setupIPC();
  }

  /**
   * 权限请求白名单。
   *
   * 不装这个处理器时，Electron 对每个请求都**静默拒绝**。后果与下载一样隐蔽：
   * 站点要 pointerLock / clipboard 写入才能继续，agent 完全看不出是被权限挡住。
   *
   * 默认只放行"不碰用户隐私、且 agent 确实需要"的几项：
   *   pointerLock            画布类应用常用，无隐私面
   *   clipboard-sanitized-write  "复制"按钮要它能用（写入是 sanititized 的，读不放）
   *   fullscreen             演示/看图常用，无隐私面
   *   localStorage/sessionStorage 等存储类（Chromium 已默认允许，列出来只为显式）
   * 摄像头/麦克风/定位**不放**：那是隐私面，应由人主动决定。
   * 覆盖：AI_BROWSER_PERMISSIONS="midi,geolocation"（追加）或 "*"（全放，慎用）。
   *
   * 拒绝也广播一条事件：否则 agent 无法区分"站点没这功能"和"被权限挡住"。
   */
  _setupPermissions() {
    const DEFAULT_ALLOW = ['pointerLock', 'clipboard-sanitized-write', 'fullscreen'];
    const raw = process.env.AI_BROWSER_PERMISSIONS;
    const allow = raw === '*' ? null : (raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_ALLOW);
    const allowed = (p) => (allow === null ? true : allow.indexOf(p) >= 0);
    this._permissionAllow = allow;
    this._onPermission = (webContents, permission, callback) => {
      if (allowed(permission)) return callback(true);
      const tid = this._tabIdOfWebContents(webContents);
      this._broadcast('permission_denied', {
        tab: tid,
        permission,
        hint: 'grant it with AI_BROWSER_PERMISSIONS="' + permission + '" or "*", or ask the user to allow it in the window',
      });
      callback(false);
    };
    // 同一份白名单，另一侧：站点用 `navigator.permissions.query()` 问"我现在有没有
    // 这个权限"。返回 true 就会被读成 granted。隐私面一律 false（详见
    // _installPermissionHandler 里那段"全 granted 自己就是指纹"）。
    this._onPermissionCheck = (webContents, permission) => allowed(permission);
    this._installPermissionHandler();
  }

  _installPermissionHandler(session) {
    const ses = session || this._session;
    try {
      // 延迟到 app ready 之后由 index.js 调 installSessionHooks(session)；
      // 这里只存回调，避免在模块加载期碰 Electron session（vitest 起不来）。
      if (ses) {
        ses.setPermissionRequestHandler(this._onPermission);
        // **必须同时装 check 这一个**（2026-11-06 实测）：只装 request 一侧时，
        // `navigator.permissions.query()` 对**每一项**都回 "granted" —— 定位、
        // 摄像头、麦克风、剪贴板读取全是 granted，而真 Chrome 全新 profile 全是
        // "prompt"。没有哪个真人浏览器会预授权摄像头和麦克风，这个组合本身就是
        // 一句"我不是正常人"（百度这类风控读它就是这一条）。
        //
        // Electron 不实现 Chrome 的 permission store，查询状态只能由这个布尔回调
        // 决定：true → granted，false → denied。它给不出 "prompt" 这个中间态，
        // 所以在"全 granted"和"没授权过的都不给"之间只能选后者 —— 后者是隐私设置
        // 严格时的常见形状，前者在现实中不存在。
        if (typeof ses.setPermissionCheckHandler === 'function') {
          ses.setPermissionCheckHandler(this._onPermissionCheck);
        }
      }
    } catch (_) { /* 无 session（单测/非 Electron 环境） */ }
  }

  // ---- 身份池 ----------------------------------------------------------

  setSessionPool(pool) {
    this._pool = pool || null;
  }

  /** 这个 session 属于哪个身份池。没有池/未知 → null（调用方按 public 处理）。 */
  profileOfSession(session) {
    if (!this._pool || !session) return null;
    try { return this._pool.profileOf(session); } catch (_) { return null; }
  }

  /** 建页时用哪个 partition。公共身份或没有池子 → 老路径（INV-1）。 */
  resolvePartition(profile) {
    if (!profile || profile === profileUtil.PUBLIC) return config.viewPartition;
    if (!this._pool) return config.viewPartition;
    return this._pool.partitionOf(profile);
  }

  /**
   * 把 session 级钩子装到**某一个** session 上。可以对多个池反复调用。
   *
   * 必须按 session 隔离，不能像以前那样只装 base：
   *   - 下载：装错 session = 页面点了导出、will-download 从不触发、文件不落盘；
   *   - 权限：装错 = 每个请求静默被拒；
   *   - client-hint 授权桶：共用一份 = A 账号收到的 Accept-CH 让 B 账号也多发
   *     高熵头，两个身份在同一指纹上串味。
   */
  installSessionHooks(session) {
    if (!session) return;
    if (!this._hookedSessions) this._hookedSessions = new Set();
    if (this._hookedSessions.has(session)) return;
    this._hookedSessions.add(session);
    // 兼容：第一个装钩子的 session 仍是 this._session（旧代码/旧测试读它）
    if (!this._session) this._session = session;
    this.downloadMonitor.attach(session);
    // onHeadersReceived 每个 Session 只能有一个处理器：MediaInline 同时负责
    // 主框架的可显示 attachment 改写，以及子 frame attachment 的通用下载接管。
    // AI_BROWSER_MEDIA_INLINE=0 只关闭前者，不关闭普通下载能力。
    this.mediaInline.install(session);
    this._installPermissionHandler(session);
    this._installClientHintBridge(session);
  }

  /**
   * 给请求补 UA-CH 头：critical 三个恒补，高熵那几个**只在服务端授权过的 origin 补**。
   *
   * 为什么必须在这一层补：Electron 33 的导航请求不带 sec-ch-ua*，而页面内的
   * fetch 带 —— 同一个浏览器对同一台服务器"两种请求两套说法"，站点把它当成
   * 指纹异常。CDP / Emulation 两条内核路径都试过（结论与实测数据见
   * shared/browser_identity.cjs 的 uaClientHintsOf 注释），内核不发的东西
   * 只能在请求出口补。
   *
   * 2026-11-05 又补了另一半：授权那一侧。本地 https 回声服务实测（tools/_oneoff/
   * wire_product.cjs，读的是**服务器收到的头**，不是 CDP 的事件视图 —— 后者看不到
   * webRequest 改过的头，用它量补头等于量不到）——
   *   真 Chrome 156：文档回 Accept-CH 之后，同 origin 的 fetch 带 11 个 sec-ch-ua*；
   *   Electron（同为 156）：只带 3 个，CDP 把 userAgentMetadata 填得再全也还是 3 个。
   * 也就是说发高熵头的那段逻辑在 Chrome 浏览器层，Electron 里根本没有。授权语义
   * 就照规范自己实现：响应里看见 Accept-CH / Link rel=accept-ch 就记进 origin 桶，
   * 之后同 origin 的请求才补对应的那几个头。**没授权一个都不许多带** —— 多带和
   * 少带一样是指纹，还把身份泄露给了没要求的站点。
   *
   * 三条约束：
   *   - 只在**缺失**时补。Blink 自己会发的请求保持内核的输出，不覆盖。
   *   - 只挂 https/wss。真 Chrome 在明文连接上也不发 critical hints，
   *     给 http 补头反而是新的不一致。
   *   - 值来自 config.identity.metadata，与 UA、navigator.userAgentData 同源。
   *
   * 关闭：AI_BROWSER_CLIENT_HINTS=0（只用于二分定位，不是常规配置）。
   */
  _installClientHintBridge(session) {
    if (!this._grantsBySession) this._grantsBySession = new WeakMap();
    if (!session || typeof session.webRequest?.onBeforeSendHeaders !== 'function') return false;
    // 每个 session 一份授权桶。共用一份的话，A 账号在某个 origin 收到的
    // Accept-CH 会让 B 账号也补上高熵头 —— 两个身份在同一指纹上串味。
    if (this._grantsBySession.has(session)) return this._clientHintBridge === true;
    const grants = acceptCh.createGrantStore(512);
    this._grantsBySession.set(session, grants);
    // 兼容：第一个池仍可从 this._acceptChGrants 读到（外部没有别处用它）
    if (!this._acceptChGrants) this._acceptChGrants = grants;
    if (!identityUtil.isEnabledByDefault(process.env.AI_BROWSER_CLIENT_HINTS)) return false;
    const critical = identityUtil.uaClientHintsOf(config.identity.metadata);
    const highEntropy = identityUtil.highEntropyClientHintsOf(config.identity.metadata);
    const filter = { urls: ['https://*/*', 'wss://*/*'] };
    try {
      // onResponseStarted 而不是 onHeadersReceived：后者已经被 media_inline 占着
      // （Electron 的 webRequest 每种回调一个 session 只能挂一个监听，挂第二个会顶掉
      // 前一个 —— 在这儿再挂一次就把"去 cookie 化媒体内联"那套悄悄废了）。
      if (typeof session.webRequest.onResponseStarted === 'function') {
        // ⚠️ 这一类"只观察不改"的监听（onResponseStarted / onCompleted / onSendHeaders）
        // Electron **只传 details，不传 callback** —— 照 onBeforeSendHeaders 的样子写
        // `callback({})` 就是每个响应抛一次 `TypeError: callback is not a function`
        // （2026-11-05 在 Google 登录那一发上实测：日志被 [fatal] uncaughtException 刷满）。
        session.webRequest.onResponseStarted(filter, (details) => {
          try {
            const names = acceptCh.parseGrant(details && details.responseHeaders);
            if (names.length) grants.add(details.url, names);
          } catch (e) {
            recordError('accept_ch_parse_failed', { message: String((e && e.message) || e).slice(0, 200) });
          }
        });
      }
      session.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
        try {
          const req = (details && details.requestHeaders) || {};
          const has = (name) => Object.keys(req).some((k) => k.toLowerCase() === name);
          const granted = grants.grantedFor(details.url);
          const wanted = { ...critical };
          if (granted) {
            for (const name of Object.keys(highEntropy)) {
              if (granted.has(name)) wanted[name] = highEntropy[name];
            }
          }
          let added = false;
          for (const name of Object.keys(wanted)) {
            if (!wanted[name] || has(name)) continue;
            req[name] = wanted[name];
            added = true;
          }
          if (added) this._clientHintAdded++;
          callback({ requestHeaders: req });
        } catch (e) {
          // 补头失败绝不能拖住请求：原样放行。
          recordError('client_hint_bridge_failed', { message: String((e && e.message) || e).slice(0, 200) });
          callback({});
        }
      });
      this._clientHintBridge = true;
      return true;
    } catch (e) {
      recordError('client_hint_bridge_failed', { message: String((e && e.message) || e).slice(0, 200) });
      return false;
    }
  }

  /** webContents → tabId。找不到返回 undefined（调用方各自决定怎么兜底）。 */
  _tabIdOfWebContents(webContents) {
    if (!webContents) return undefined;
    for (const [tid, view] of this.tabs) {
      if (view && view.webContents === webContents) return tid;
    }
    return undefined;
  }

  static _instance = null;
  static getInstance(browserWindow) {
    if (!PageManager._instance) PageManager._instance = new PageManager(browserWindow);
    return PageManager._instance;
  }

  _setupIPC() {
    const self = this;
    // Match by request id — robust under concurrent requests / multi-tab.
    // FIFO broke when getTree/executeAction/evaluate raced: the first response
    // resolved whichever pending promise happened to be first in the map,
    // not the one that actually triggered it.
    ipcMain.on('ai:tree', (_event, payload) => {
      const id = payload && payload.id;
      const pending = (id !== undefined) ? self._pendingRequests.get(id) : null;
      // 归属校验：谁的 tab 发的、什么通道。详见 shared/ipc_guard.cjs 顶部注释
      // （页面曾经能通过 __ai_browser__.sendTree 撞号喂假树）。
      if (acceptResult({ senderTab: self._tabIdForContents(_event.sender), pending, expectedKind: 'tree' })) {
        self._pendingRequests.delete(id);
        pending.resolve(payload);
      }
    });

    ipcMain.on('ai:action_result', (_event, result) => {
      const id = result && result.id;
      const pending = (id !== undefined) ? self._pendingRequests.get(id) : null;
      if (acceptResult({ senderTab: self._tabIdForContents(_event.sender), pending, expectedKind: 'action' })) {
        self._pendingRequests.delete(id);
        // Strip routing id from the payload before resolving.
        const { id: _drop, ...clean } = result;
        pending.resolve(clean);
      }
    });

    // ai:diff 已删除：它唯一的产出者是 preload 暴露给页面的 sendDiff，而那个
    // 暴露面在 2026-10-31 被移除（页面可借它伪造 dom_change）。通道一并删掉，
    // 免得留下"能收但没人发"的死路。

    ipcMain.on('ai:observation_flush_result', (_event, result) => {
      const id = result && result.id;
      const pending = (id !== undefined) ? self._pendingRequests.get(id) : null;
      const senderTab = self._tabIdForContents(_event.sender);
      if (!acceptResult({ senderTab, pending, expectedKind: 'observation_flush' })) return;
      // tabId alone is insufficient: it can be reused while a timed-out renderer
      // is still alive. The ACK must come from the exact WebContents that we flushed.
      if (pending.webContents !== _event.sender) return;
      self._pendingRequests.delete(id);
      pending.resolve({ ready: result.ready === true, pending: Number(result.pending) || 0 });
    });

    ipcMain.on('ai:event', (_event, payload) => {
      // Tag events by the exact WebContents that produced them. Unknown senders
      // cannot publish page changes into another Agent's workspace.
      const tab = eventFromTab({ senderTab: self._tabIdForContents(_event.sender) });
      if (tab === null || !payload || typeof payload.event !== 'string') return;
      const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
      const state = self._observationState(tab, self._getView(tab), true);

      if (payload.event === 'observation_watcher_ready') {
        pageObservation.setWatcherReady(state, data.ready === true);
        self._broadcast('observation_ready', {
          tab, ready: state.watcherReady, coverage: 'main-document-mutations; all-frame-document-navigation',
          document_epoch: state.documentEpoch,
        });
        return;
      }

      if (payload.event === 'observation_change') {
        const recorded = [];
        const changes = Array.isArray(data.changes) ? data.changes.slice(0, pageObservation.CHANGE_LIMIT) : [];
        for (const change of changes) {
          const entry = pageObservation.appendChange(state, change);
          if (entry) recorded.push(entry);
        }
        if (data.overflow === true || changes.length === 0 && data.unknown_change === true) {
          const entry = pageObservation.appendChange(state, {
            type: 'content_changed', scope: 'document', source: 'mutation_overflow', reason: 'observer_batch_overflow',
          });
          if (entry) recorded.push(entry);
        }
        if (recorded.length) {
          self._broadcast('observation_change', {
            tab, events: recorded, next_cursor: state.eventCursor,
            document_epoch: state.documentEpoch, semantic_revision: state.semanticRevision,
          });
        }
        return;
      }

      if (payload.event === 'notice_appeared') {
        const entry = pageObservation.appendChange(state, { ...data, type: 'notice' });
        if (entry) self._broadcast('notice_appeared', {
          ...entry, tab, next_cursor: state.eventCursor,
          document_epoch: state.documentEpoch, semantic_revision: state.semanticRevision,
        });
        return;
      }

      // Keep the pre-existing captcha and legacy event contracts unchanged.
      if (payload.event === 'captcha_appeared') {
        const els = (data && data.elements) || [];
        self._recordCaptchaWall('dom', tab, {
          elements: (Array.isArray(els) ? els : []).slice(0, 6).map((el) => String((el && (el.text || el.tag || el.selector)) || '').slice(0, 80)),
        });
      }
      self._broadcast(payload.event, { ...data, tab });
    });

  }

  _observationState(tabId, view = this._getView(tabId), create = false) {
    if (tabId === undefined || tabId === null || !view || !view.webContents) return null;
    let state = this._observationStates.get(tabId);
    if (state && state.webContents !== view.webContents) {
      this._observationStates.delete(tabId);
      state = null;
    }
    if (!state && create) {
      let initialDocumentEpoch = 0;
      try {
        if (view.webContents.getURL && view.webContents.getURL()) initialDocumentEpoch = 1;
      } catch (_) { /* unknown initial URL remains epoch zero */ }
      state = pageObservation.createState({ tabId, webContents: view.webContents, initialDocumentEpoch });
      this._observationStates.set(tabId, state);
    }
    return state || null;
  }

  async _flushObservationWatcher(tabId, timeoutMs = 750) {
    const view = this._getView(tabId);
    if (!view || !view.webContents || view.webContents.isDestroyed()) return { ready: false, reason: 'view_unavailable' };
    const wc = view.webContents;
    const state = this._observationState(tabId, view, true);
    if (!state) return { ready: false, reason: 'observation_state_unavailable' };
    if (!state.watcherReady) return { ready: false, reason: 'watcher_not_ready' };
    const id = ++this._requestId;
    const result = await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const pending = {
        tabId, webContents: wc, kind: 'observation_flush',
        resolve: (value) => finish(value),
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (this._pendingRequests.get(id) === pending) this._pendingRequests.delete(id);
        resolve(value);
      };
      this._pendingRequests.set(id, pending);
      timer = setTimeout(() => finish({ ready: false, reason: 'flush_timeout' }), timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      try { wc.send('ai:observation_flush', { id }); }
      catch (_) { finish({ ready: false, reason: 'flush_send_failed' }); }
    });
    return result;
  }

  _attachObservation(res, tabId, view, options = {}) {
    if (!res || !res.tree) return res;
    const state = this._observationState(tabId, view, true);
    if (!state) return res;
    res.observation = pageObservation.registerObservation(state, res.tree, {
      coverage: 'main-document-mutations; all-frame-document-navigation',
      projection: options.projection || 'full',
    });
    return res;
  }

  async getChanges(since, tabId) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view || !view.webContents || view.webContents.isDestroyed()) return { ok: false, tab: tid, error: 'no-such-tab' };
    await this._flushObservationWatcher(tid);
    const state = this._observationState(tid, view, true);
    const result = pageObservation.getChanges(state, since);
    return {
      ...result,
      watcher_ready: !!state.watcherReady,
      coverage: 'main-document-mutations; all-frame-document-navigation',
    };
  }

  // webContents -> tabId 反查。window.open 垫片需要知道是哪个 tab 发起的
  // （记 _openedTabs 供 auto-follow 用）；ipc-message 的 sender 就是发起
  // tab 的 webContents。
  _tabIdForContents(wc) {
    if (!wc) return null;
    for (const [tid, view] of this.tabs) {
      if (view && view.webContents === wc) return tid;
    }
    return null;
  }

  _broadcast(eventType, data) {
    for (const [sessionId, eventTypes] of this.subscriptions) {
      if (eventTypes.has(eventType) || eventTypes.has('*')) {
        const ws = this._wsClients.get(sessionId);
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', method: eventType, params: data }));
        }
      }
    }
  }

  registerClient(sessionId, ws) {
    this._wsClients.set(sessionId, ws);
  }

  /**
   * 把这个连接"自己的工作标签页"记下来。
   * 断开连接时**不关页面**：agent 进程退出后，人可能正想看看它干到哪了。
   */
  // ---- 标签页归属 ----------------------------------------------------------
  //
  // 组 id 有两条来源：HUMAN_GROUP（人点「+」、启动页、人点链接派生出来的页）
  // 和 groupIdForSession(sessionId)（一个 agent 连接一组）。
  // 一个组没有标签页了就删掉 —— 否则标签栏会积一堆空的分组。

  /** 建（或取）一个 agent 的组。label 是给人看的（"Agent 2" / 客户端名）。 */
  /**
   * 建（或取）一个 agent 的组。
   *
   * 归属键有两层，别混：
   *   groupKey —— 一个**进程**的身份（MCP server 启动时生成，重连不变）
   *   scope    —— 一个**agent 身份**（客户端名 + 工作目录），进程死了它还在
   *
   * 为什么必须有第二层（2026-11-29 第二轮，用户报"一个 agent 还是开多个组"）：
   * 客户端的每次新会话都会拉起一个新的 MCP 进程 → 新 groupKey → 新组；
   * 旧组因为还留着页不会被回收。于是同一件事干一天，标签栏上就有三个组，
   * 编号还是 Agent 37 / 41 / 45（序号只涨不复用，看着像来了三个 agent）。
   * 实测复现：连续起两个 MCP server 各 navigate 一次 → 两个组。
   *
   * 规则（按顺序命中，第一个成立就用它）：
   *   ① 这条连接已经绑过组 → 不换（否则 new_tab 和 navigate 会分家）
   *   ② 这个 key 认识 → 还是那一组（进程内重连走这条，最常用）
   *   ③ key 陌生（新进程）+ 同 scope 有空闲组 → **收养**它：页还在，编号颜色不变
   *   ④ 都没有 → 新建一组，编号/颜色按身份缓存复用（不跳号）
   *
   * 收养只在"组里没有任何活跃连接"时发生，所以并发是安全的：
   * 同一框架里两个 agent 同时干活，先到的占着组，后到的只能新建 ——
   * 这正是用户要的"多个 agent 各自一组"；而先后两次会话（人看起来是同一个
   * agent 在接着干）会落到同一组，正是用户抱怨的那个现象的解法。
   */
  ensureGroup(groupKey, label, opts) {
    const key = String(groupKey || '');
    const o = opts || {};
    const wantLabel = String(label || '').trim().slice(0, 24);
    const scope = String(o.scope || '').slice(0, 80);
    const sid = o.sessionId ? String(o.sessionId) : '';
    // 组的"出生身份"。它不是配额、不参与标签页归属，只用于一件事：
    // 收养时要求身份一致 —— 换了账号的 agent 不能接手上一个账号的旧页面。
    const wantProfile = o.profile ? String(o.profile) : null;

    // ① 本连接已绑定且组还活着（身份必须一致）
    if (sid) {
      const bound = this._sessionGroup.get(sid);
      const bg = bound ? this._groups.get(bound) : null;
      if (bg && (bg.profile || null) === wantProfile) {
        if (wantLabel && !bg.customLabel) bg.label = wantLabel;
        if (o.capped === true) bg.capped = true;
        if (scope && !bg.scope) bg.scope = scope;
        return bg;
      }
    }

    // ② 这个进程的 key 命中（身份不一致就当没命中）
    let gid = this._keyToGroup.get(key);
    let g = gid ? this._groups.get(gid) : null;
    if (g && (g.profile || null) !== wantProfile) { g = null; gid = null; }

    // ③ 进程换了（新会话）：同 scope、**同身份**的空闲组才是"我上一次那个"
    if (!g && scope) {
      const cand = this._adoptableGroup(scope, wantProfile);
      if (cand) { g = cand; gid = cand.id; }
    }

    if (!g) {
      // ④ 新建。编号/颜色优先复用身份缓存 —— 组被回收过也不换号。
      //    缓存按 **scope** 存（没有 scope 才退回组 id）：进程换了 key 也就换了 id，
      //    按 id 存的话同一个 agent 每次新会话都会拿到新编号。
      // 身份参与 id：同一个 key 换账号时必须是一个新组，不能覆盖旧组的记录。
      const id = tabGroup.groupIdForSession(wantProfile ? key + '@' + wantProfile : key);
      const identKey = scope || id;
      let ident = this._groupIdent.get(identKey);
      // 身份缓存只在"那个号没人用"时才复用。并发场景下同一个 scope 会有两组
      // （先到的收养了旧组，同时又起的那个只能新建），这时候如果还照着缓存发号，
      // 标签栏上就会出现两个都叫 "Agent 3" 的组 —— 比多一组更难理解。
      if (ident && ident.gid && ident.gid !== id && this._groups.has(ident.gid)) ident = null;
      const seq = ident ? ident.seq : (this._groupSeq += 1);
      g = {
        id,
        kind: 'agent',
        scope,
        profile: wantProfile,
        seq,
        label: ident && ident.customLabel ? ident.label : (wantLabel || (ident && ident.label) || ('Agent ' + seq)),
        // 用户手动改过名后，agent 重连不能再用客户端自动名称覆盖它。
        customLabel: !!(ident && ident.customLabel),
        // 颜色按组的诞生顺序取，不按 key 哈希：人记的是"紫色的那个"，
        // 哈希出来每组都可能撞色。
        color: (ident && ident.color) || tabGroup.colorFor(seq - 1),
        limit: tabGroup.limitFromEnv(process.env),
        // capped = 这个组受限额约束。只有**声明过自己是 agent** 的连接才有
        // （ui.hello）；裸 WS（e2e / 脚本 / 调试）拿到组只是为了让标签页有归属，
        // 不受限 —— 否则一次性开二十个标签的回归套件会突然报 group-full。
        capped: false,
        // 这个组现在被哪几个连接用着。最后一个连接走了、组里又没页 → 整组回收。
        // 不看这个的话，CLI 每条命令、每次断线重连都会在 _groups 里留一个空组。
        sessions: new Set(),
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      };
      gid = id;
      // 同一个客户端并发两个组时，光靠客户端名分不出谁是谁（两组都叫 "Trae"）。
      // 撞名就补一个编号后缀 —— 标签栏上"Trae"和"Trae #4"至少能指着说话。
      if (this._labelTaken(g.label, id)) {
        g.label = `${String(g.label).replace(/ #\d+$/, '')} #${seq}`;
      }
      this._groups.set(gid, g);
      this._groupIdent.set(identKey, { seq, color: g.color, label: g.label, customLabel: g.customLabel === true, at: Date.now(), gid });
    } else {
      if (wantLabel && !g.customLabel) g.label = wantLabel;
      if (scope && !g.scope) g.scope = scope;
      g.lastUsedAt = Date.now();
    }

    if (o.capped === true) g.capped = true;
    if (key) {
      this._keyToGroup.set(key, gid);
      this._pruneKeyMap();
    }
    // 连接 → 组的反查：unregisterClient 收这条连接时要知道去哪个组里销号。
    // 同一个组可以被多条连接共用（同一个 agent 重连、或同时开了两个通道），
    // 所以这里记的是"引用"，不是"所有权"。
    if (sid) {
      if (!(g.sessions instanceof Set)) g.sessions = new Set();
      g.sessions.add(sid);
      delete g.idleSince;
      this._sessionGroup.set(sid, gid);
    }
    return g;
  }

  /**
   * 开一个**无痕组**：一份独立的 cookie 罐 + 一个独立的组，关掉即清空。
   *
   * 与"具名 profile"的区别只有两点，但两点都是本质的：
   *   1. 身份是**临时**的（名字带 `~`）→ partition 不带 `persist:` → 内存 session，
   *      退出即消失，磁盘上不留目录。具名池是"下次还要用"，无痕组是"这次用完就没了"。
   *   2. 它总是**新开一组**，不与任何已有组共用。判据简单到不会错：
   *      想串味的人不会用无痕，用无痕的人要的就是"干净的一间"。
   *
   * 失败（池到顶）时把刚建的组撤掉 —— 否则标签栏上会挂一个 0 页的"无痕 N"。
   */
  newPrivateTab(url) {
    const seq = (this._privateSeq += 1);
    const profile = profileUtil.ephemeralName(seq);
    const id = 'private:' + seq;
    const g = {
      id,
      kind: 'private',
      scope: '',
      profile,
      seq,
      label: '无痕 ' + seq,
      // 灰色：与组色板里那六个彩色区分开 —— 无痕不是一个"agent"，是一种状态。
      color: '#8f8f96',
      // 无痕组**不受**每组上限约束：那个上限是给 agent 的（防它用"再开一页"回避决定），
      // 而这是人自己点出来的屋子，人想开几页就开几页。以前这里写了 limit=8 却没真的
      // 拦（decideOpen 只认 `agent:` 前缀），结果是标签栏/浮层显示"10/8" ——
      // 一个不存在的配额，看着像 bug，也确实误导（2026-12-05 用户报"9 个以上错乱"）。
      limit: null,
      capped: false,
      sessions: new Set(),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    this._groups.set(id, g);
    try {
      return this.newTab(url, { group: id, profile });
    } catch (e) {
      this._groups.delete(id);
      try {
        const p = this._pool && this._pool.remove(profile);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) { /* 池没建起来，没什么可清 */ }
      throw e;
    }
  }

  /**
   * 在**已有的组**里再开一页（无痕组浮层上的「+」走这里）。
   *
   * 与 newPrivateTab 是两件不同的事：那个是"再开一间屋子"（新组 + 新池），
   * 这个是"同一间屋子里再开一扇门" —— **不新建组、不新建池**，身份从组上继承。
   * 无痕组尤其需要它：组里只有一页时，人在这个身份下开不了第二个页
   * （点标签栏的「+」会落到公共池，那是另一个人）。
   *
   * 组满（agent 组的上限）时明确报错，不走"悄悄淘汰一页"那条路：淘汰是给
   * 站点自己的弹窗用的（它们的脚本在等窗口），人点「+」应该看到一句解释。
   */
  newTabInGroup(groupId, url = null) {
    if (!groupId || groupId === tabGroup.HUMAN_GROUP) return this.newTab(url);
    const g = this._groups.get(groupId);
    if (!g) {
      throw new profileUtil.ProfileError('group_not_found', `no such tab group: ${groupId}`);
    }
    const cap = this.canOpenInGroup(groupId);
    if (!cap.allowed) {
      throw new profileUtil.ProfileError(
        'group_full',
        `this tab group is full (${cap.count}/${cap.limit}); close a page in it first`
      );
    }
    // 身份从组上读：无痕组是 `~private-N`，具名组是 a1，人的组没有身份（走公共池）。
    return this.newTab(url, { group: groupId, profile: g.profile || undefined });
  }

  /**
   * 找一个可以被收养的同身份组：同 scope、**没有活跃连接**、闲置够久。
   * 多个候选时取最近用过的 —— agent 刚用完的那一组最可能还想接着干。
   */
  _adoptableGroup(scope, wantProfile) {
    const now = Date.now();
    const want = wantProfile || null;
    let best = null;
    let bestAt = -1;
    for (const g of this._groups.values()) {
      if (g.kind !== 'agent' || g.scope !== scope) continue;
      // 换了账号就不收养：旧组里是上一个身份的页面，接过来等于让新身份
      // 直接看/操作别人的登录态。宁可多一个新组。
      if ((g.profile || null) !== want) continue;
      if (g.sessions instanceof Set && g.sessions.size) continue;  // 有人正在用，不抢
      const idle = Number(g.idleSince) || 0;
      if (idle && now - idle < GROUP_ADOPT_IDLE_MS) continue;      // 刚断开，可能在重连
      const at = Number(g.lastUsedAt) || Number(g.createdAt) || 0;
      if (at > bestAt) { best = g; bestAt = at; }
    }
    return best;
  }

  /** 这个显示名是不是已经有别的组在用了（撞名时新建的那个要加后缀）。 */
  _labelTaken(label, exceptId) {
    const want = String(label || '');
    for (const [gid, g] of this._groups) {
      if (gid === exceptId) continue;
      if (g.label === want) return true;
    }
    return false;
  }

  /** key → 组 的反查表别无限长：顺手把指向已删组的条目清掉。 */  _pruneKeyMap() {
    if (this._keyToGroup.size <= 128) return;
    for (const [k, gid] of this._keyToGroup) {
      if (!this._groups.has(gid)) this._keyToGroup.delete(k);
    }
  }

  /** 组要被删之前留个身份证，下次同一个身份回来还叫这个名字、还是这个颜色。 */
  _rememberGroupIdentity(g) {
    if (!g || !g.id) return;
    this._groupIdent.set(g.scope || g.id, {
      seq: Number(g.seq) || 0,
      color: g.color,
      label: g.label,
      customLabel: g.customLabel === true,
      at: Date.now(),
      gid: g.id,
    });
    if (this._groupIdent.size > 64) {
      // 只保留最近 64 个身份：这是给人看的编号，不是审计记录。
      const entries = [...this._groupIdent.entries()].sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
      for (let i = 0; i < entries.length - 64; i++) this._groupIdent.delete(entries[i][0]);
    }
  }

  groupOfTab(tabId) {
    return this._tabGroup.get(tabId) || tabGroup.HUMAN_GROUP;
  }

  groupMeta(groupId) {
    const id = groupId || tabGroup.HUMAN_GROUP;
    if (id === tabGroup.HUMAN_GROUP) {
      return { id, kind: 'human', label: '我的标签页', color: null, limit: null };
    }
    return this._groups.get(id) || { id, kind: 'agent', label: id, color: null, limit: null };
  }

  /** Rename a live group without allowing subsequent agent refreshes to undo it. */
  renameGroup(groupId, label) {
    const id = String(groupId || '');
    const g = id && id !== tabGroup.HUMAN_GROUP ? this._groups.get(id) : null;
    if (!g) return { ok: false, error: 'group_not_found', message: '标签组已不存在' };

    const next = String(label == null ? '' : label)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 32);
    if (!next) return { ok: false, error: 'empty_label', message: '组名不能为空' };

    const folded = next.toLocaleLowerCase();
    for (const other of this._groups.values()) {
      if (other.id !== id && String(other.label || '').toLocaleLowerCase() === folded) {
        return { ok: false, error: 'label_in_use', message: '已经有另一个标签组使用这个名称' };
      }
    }

    g.label = next;
    g.customLabel = true;
    g.lastUsedAt = Date.now();
    if (g.kind !== 'private') {
      const key = g.scope || g.id;
      const old = this._groupIdent.get(key) || {};
      this._groupIdent.set(key, {
        ...old,
        seq: Number(g.seq) || Number(old.seq) || 0,
        color: g.color || old.color,
        label: next,
        customLabel: true,
        at: Date.now(),
        gid: g.id,
      });
    }
    return { ok: true, label: next };
  }

  /** 组里还有哪些页（按 tabId 升序 = 创建顺序）。 */
  tabsInGroup(groupId) {
    const out = [];
    for (const [id, view] of this.tabs) {
      if (this.groupOfTab(id) === groupId) {
        // 存活判定收敛到 shared/view_liveness.cjs：视图被销毁后
        // `view.webContents` 会变 undefined，裸解引用会击穿主进程
        // （2026-10-30 白屏事故那一类）。这里填 null 而不是整条丢掉 ——
        // 调用方要看到"这页还在、但已经读不到 URL"。
        out.push({
          id,
          url: isAlive(view) ? view.webContents.getURL() : null,
          usedAt: this._tabUsedAt.get(id) || 0,
          dialog: this._openDialogs.has(id) ? true : undefined,
          // 淘汰的两条例外条件（判据在 shared/tab_group.cjs 的 pickEvictable）。
          // 只给真值：这条记录会进 listGroups 的回执，字段该出现时才出现。
          draft: this._tabHasDraft.get(id) === true ? true : undefined,
          downloading: this.downloadMonitor.hasActive(id) ? true : undefined,
        });
      }
    }
    return out;
  }

  /** 这个组还能不能再开一页。 */
  canOpenInGroup(groupId) {
    const meta = this.groupMeta(groupId);
    // 没被标记 capped 的组（裸 WS / 脚本拿到的组）不限量：组只是个归属标签。
    if (meta.capped !== true) return { allowed: true, count: this.tabsInGroup(groupId).length, limit: null, remaining: null };
    return tabGroup.decideOpen({
      group: groupId,
      count: this.tabsInGroup(groupId).length,
      limit: meta.limit,
    });
  }

  /** 组满时的牺牲品：最久没用、不在看、没有等人点的对话框。没有就返回 null。 */
  pickEvictableInGroup(groupId, exceptTabId) {
    const meta = this.groupMeta(groupId);
    if (tabGroup.isHumanGroup(groupId)) return null;
    if (meta.capped !== true) return null;   // 不受限的组永远不需要牺牲谁
    if (meta.limit && this.tabsInGroup(groupId).length < meta.limit) return null;
    return tabGroup.pickEvictable({
      tabs: this.tabsInGroup(groupId),
      except: exceptTabId,
      activeTab: this.activeTab,
    });
  }

  /**
   * 记录"这一页刚被用过"，供 LRU 淘汰排序。
   * 只在导航/动作这类**作用于页面**的地方调：读一次树不算用过，
   * 否则 agent 循环读树会让真正在用的页被判定为"新"，反而淘汰掉该留的。
   */
  touchTab(tabId) {
    if (tabId === undefined || tabId === null) return;
    this._tabUsedAt.set(tabId, Date.now());
  }

  /**
   * 记 / 销"这一页有还没提交的内容"。
   *
   * 置位：ui.act 的 type / setContent / paste（见 shared/tab_group.cjs 的 draftEffect）。
   * 清除：clear 动作、主框架导航（表单已经被提交或整页换掉了，没有草稿可丢）。
   * 页内导航（pushState / #hash）**不**清：那正是"提交后不重载页面"的现代写法，
   * 站内 SPA 的发私信、发评论走的就是这条路 —— 清早了等于保护不存在。
   * 保险起见这条路留了个反向兜底：真被保护住的组宁可超限，也不牺牲正在用的页。
   */
  _setDraft(tabId, hasDraft) {
    if (tabId === undefined || tabId === null) return;
    if (hasDraft) this._tabHasDraft.set(tabId, true);
    else this._tabHasDraft.delete(tabId);
  }

  /** 标签栏/接口用的分组清单（空组已在上面的清理里去掉，这里再滤一遍保险）。 */
  listGroups() {
    const out = [];
    for (const [gid, meta] of this._groups) {
      const tabs = this.tabsInGroup(gid);
      if (!tabs.length) continue;
      // sessions 是内部引用计数（Set），seq 是内部编号：都不进回执 ——
      // 既不给人看，序列化出来也只是 {} 或者一个没人用的数字。
      const { sessions, seq, ...pub } = meta;
      out.push({ ...pub, count: tabs.length });
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  /**
   * 把"撞上风控墙"的那一发原样写进错误日志（`ui.errors` / `browse_errors` 能读到）。
   *
   * 记什么、为什么：URL、状态码、上一页、以及**同 tab 最近 10 条请求**。风控判据从来
   * 不是单个字段，而是"这一发之前发生过什么"（是不是从自己首页提交的、有没有正常
   * 加载子资源、有没有连着搜好几发）。只记一个验证页 URL 等于没记。
   *
   * 两个入口，别只挂一个：
   *   kind='dom' 页内盖层（preload 的 scanCaptcha 扫到，URL 不变，只看 URL 会漏）
   *   kind='nav' 跳到验证页 / 验证 iframe（did-frame-navigate 命中 CAPTCHA_WALL_RE）
   */
  _recordCaptchaWall(kind, tabId, extra = {}) {
    let url = extra.url || '';
    let recent = [];
    const prev = this._lastMainUrl.get(tabId) || '';
    try {
      if (!url) {
        const view = this.tabs.get(tabId);
        const wc = view && view.webContents;
        url = (wc && !wc.isDestroyed() && wc.getURL && wc.getURL()) || '';
      }
      recent = this.networkMonitor.list({ tab: tabId, limit: 10 }).requests
        .map((r) => (r.method || 'GET') + ' ' + String(r.url).slice(0, 110) + (r.status ? ' -> ' + r.status : ''));
    } catch (_) { /* 记现场失败绝不许影响页面 */ }
    try {
      recordError('captcha_wall', {
        kind,
        tab: tabId,
        url: String(url).slice(0, 300),
        prev_url: String(prev).slice(0, 300),
        ...extra,
        recent_requests: recent,
        hint: '风控墙现场：kind=dom 是页内盖层，kind=nav 是跳到了验证页/验证帧。看 prev_url 与 recent_requests，别只看 url',
      });
    } catch (_) { /* 同上 */ }
  }

  /**
   * "返回"的唯一入口（工具条按钮 / 错误页上的按钮 / 快捷键都走这里）。
   *
   * **只用历史栈，不另记"上一个页面"**。记住单值只能退一层，用户再点一次就
   * 落到那张错误页上，等于换个死循环（2026-11-29 用户当场指出）。
   *
   * 做法：从当前条目往前逐个看，**跳过两类垃圾条目**，落到第一个真实页面上；
   * 再点一次就从那个位置继续往前找 —— 所以"继续返回"是一路能退的。
   *
   *   ① 我们自己加载的错误页（file://…/error_page.html）—— 展示层临时文档，
   *      不该成为落点；
   *   ② 刚加载失败过的地址（_failedNav）—— 点回去只会重新失败一次，
   *      然后又被错误页接住，看效果就是"点了没反应"。
   *
   * 为什么不是"删掉这些条目"：Chromium 不提供删除单条历史的 API，
   * `loadURL(url,{replace:true})` 对失败条目也不生效（实测过）。跳过是唯一
   * 能既保持"一步一层"、又不让用户撞墙的做法。
   *
   * 返回 true 表示动作已发出，false 表示前面没有可退的真实页面（按钮该是灰的）。
   */
  back(tabId) {
    const id = tabId === undefined ? this.activeTab : tabId;
    const view = this._getView(id);
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return false;
    const nh = wc.navigationHistory;
    if (!nh) return false;
    const entries = typeof nh.getAllEntries === 'function' ? nh.getAllEntries() : [];
    const idx = typeof nh.getActiveIndex === 'function' ? nh.getActiveIndex() : -1;
    if (entries.length && idx >= 0) {
      const failed = this._failedNav.get(id);
      const isJunk = (u) => ERROR_PAGE_RE.test(u) || (!!failed && failed.has(u));
      let target = -1;
      for (let i = idx - 1; i >= 0; i--) {
        if (!isJunk(String((entries[i] && entries[i].url) || ''))) { target = i; break; }
      }
      if (target < 0) return false;           // 前面全是垃圾条目，没有真实页面
      if (typeof nh.goToIndex === 'function') nh.goToIndex(target);
      else nh.goBack();
      return true;
    }
    // 拿不到条目（老内核 / 异常状态）就退回原生回退，至少不会假装什么都没发生
    if (nh.canGoBack()) { nh.goBack(); return true; }
    return false;
  }

  /**
   * 把"刚失败的那一发"从历史里真的删掉。
   *
   * `navigationHistory.removeEntryAtIndex(i)` 删不了**当前激活**的那条，所以调用
   * 时机放在错误页加载完成之后 —— 那时激活的是错误页，失败条目在它前面一格。
   * 删掉之后栈就是干净的：[.., b, error_page]，点返回一步到 b，再点继续往前。
   *
   * 删不掉（内核不提供这个 API / 索引对不上 / 返回 false）就把它留在 `_failedNav`
   * 里，由 back() 跳过 —— 两条路都走不通时，用户也不该一脚踩回那条打不开的地址上。
   */
  _dropFailedEntry(tabId, failedUrl) {
    if (!failedUrl) return;
    const view = this._getView(tabId);
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    const nh = wc.navigationHistory;
    let removed = false;
    try {
      if (nh && typeof nh.removeEntryAtIndex === 'function' && typeof nh.getAllEntries === 'function') {
        const entries = nh.getAllEntries();
        const idx = typeof nh.getActiveIndex === 'function' ? nh.getActiveIndex() : -1;
        // 从当前条目往前找最近一条"url 就是失败地址"的（栈顶是错误页自己）
        for (let i = idx - 1; i >= 0; i--) {
          if (String((entries[i] && entries[i].url) || '') === failedUrl) {
            removed = nh.removeEntryAtIndex(i) === true;
            break;
          }
        }
      }
    } catch (_) { removed = false; }
    if (removed) {
      // 真删掉了，"跳过名单"里那条也就不需要了
      try {
        const failed = this._failedNav.get(tabId);
        if (failed) failed.delete(failedUrl);
      } catch (_) { /* 记账失败不影响导航 */ }
      return;
    }
    try {
      let failed = this._failedNav.get(tabId);
      if (!failed) { failed = new Set(); this._failedNav.set(tabId, failed); }
      failed.add(failedUrl);
      if (failed.size > 50) failed.delete(failed.values().next().value);
    } catch (_) { /* 同上 */ }
  }

  _forgetTab(tabId) {
    const gid = this._tabGroup.get(tabId);
    this._tabGroup.delete(tabId);
    this._tabUsedAt.delete(tabId);
    this._pendingNavUrl.delete(tabId);
    this._initialNavigationTabs.delete(tabId);
    this._lastMainUrl.delete(tabId);
    this._failedNav.delete(tabId);
    if (!gid || gid === tabGroup.HUMAN_GROUP) return;
    // 组空了就删：留在 Map 里会让标签栏出现一个 0 页的分组。
    // 删之前先把"身份证"存下来 —— 同一个身份下次回来还是原来的编号和颜色，
    // 不会从 "Agent 37" 变成 "Agent 41"（那会让人以为又多了一个 agent）。
    if (!this.tabsInGroup(gid).length) {
      const g = this._groups.get(gid);
      if (g) {
        // 无痕组不进行"身份缓存"：它是一次性的，记住编号只会让下一次的
        // 「无痕 N」从一个奇怪的数字开始。
        if (g.kind !== 'private') this._rememberGroupIdentity(g);
        // 组空了就把那份内存 session 也放掉：否则每开一次「+无痕」都留一个
        // BrowserContext 在池里，内存只涨不落。
        if (g.kind === 'private' && g.profile && this._pool) {
          try {
            const p = this._pool.remove(g.profile);
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch (_) { /* 释放失败不影响关页 */ }
        }
      }
      this._groups.delete(gid);
      this._pruneKeyMap();
    }
  }

  /** 把一页挪进某个组（人"接手" agent 的页 / 反向都走这条）。 */
  moveToGroup(tabId, groupId) {
    if (!this.tabs.has(tabId)) return false;
    this._tabGroup.set(tabId, groupId || tabGroup.HUMAN_GROUP);
    // 归属一换，"这页的声音该不该出喇叭"的答案就可能跟着换：人接手 agent 的页
    // 之后切走，它变成"人自己开的后台页"，按 Chrome 的行为应该继续响。
    this._applyMute(tabId);
    return true;
  }

  bindSessionTab(sessionId, tabId) {
    if (!sessionId) return;
    if (tabId === undefined || tabId === null) this._sessionTab.delete(sessionId);
    else this._sessionTab.set(sessionId, tabId);
  }

  sessionTabOf(sessionId) {
    if (!sessionId) return null;
    const t = this._sessionTab.get(sessionId);
    return t === undefined ? null : t;
  }

  /**
   * 这条连接归属哪个组。
   *
   * 不能假设它等于 `agent:<sessionId>` —— 进程换了身份（scope 相同）时组会被
   * **收养**，id 还是上一个进程那个。list_tabs 回执的 `mine` 标记靠它，
   * 猜错的话 agent 会看到一个"没有自己的组"。
   */
  groupOfSession(sessionId) {
    if (!sessionId) return null;
    const gid = this._sessionGroup.get(sessionId);
    return gid && this._groups.has(gid) ? gid : null;
  }

  /**
   * 这次调用操作哪个标签页。判据只有 shared/tab_route.cjs 一处，这里只把
   * "当前有哪些标签页"和"人眼看的是哪个"喂给它。
   * 返回 {tab, source, error?}：error 存在时调用方必须**报错**，不许就近挑一个。
   */
  resolveTargetTab({ explicit, sessionId } = {}) {
    return tabRoute.resolveTarget({
      explicit,
      session: this.sessionTabOf(sessionId),
      active: this.activeTab,
      tabs: Array.from(this.tabs.keys()),
    });
  }

  unregisterClient(sessionId) {
    this._wsClients.delete(sessionId);
    this.subscriptions.delete(sessionId);
    this._sessionTab.delete(sessionId);
    // 组的引用计数：这条连接走了，从它所属的组里销号。
    //   · 组里没别的连接、也没有页 → 整组回收（CLI 每条命令、纯探测连接都走这条，
    //     否则 _groups 会随连接数无限累积，_groupSeq 一直涨、新组颜色跟着漂）
    //   · 组里还有页 → **保留**。人可能还要看 agent 干到哪一步；agent 自己的进程
    //     重连后也会拿同一个 key 找回这一组继续干（2026-11-29 用户要的行为）。
    const gid = this._sessionGroup.get(sessionId);
    if (!gid) return;
    this._sessionGroup.delete(sessionId);
    const g = this._groups.get(gid);
    if (!g) return;
    if (g.sessions instanceof Set) g.sessions.delete(String(sessionId));
    const noClients = !(g.sessions instanceof Set) || g.sessions.size === 0;
    if (!noClients) return;
    // 记下"没人用了"的时刻：另一个进程想收养这个组，得等过 GROUP_ADOPT_IDLE_MS，
    // 免得 A 刚断线重连的那一瞬间被 B 抢走（见 ensureGroup ③）。
    g.idleSince = Date.now();
    this._rememberGroupIdentity(g);
    if (!this.tabsInGroup(gid).length) this._groups.delete(gid);
  }

  /**
   * 视图几何的**唯一**公式。此前 `_layoutAllViews` 与 `_layoutView` 各抄一份，
   * 改一处忘另一处必然漏（历史上就漏过 inset：新建 tab 走的是 _layoutView）。
   */
  _viewBounds(bounds) {
    // `_bottomInset`：窗口底部被别的东西占掉的高度（目前只有主进程异常横幅）。
    const inset = this._bottomInset || 0;
    return {
      x: 0,
      y: config.tabBarHeight,
      width: bounds.width,
      height: Math.max(0, bounds.height - config.tabBarHeight - inset),
    };
  }

  /** 当前内容区（视图坐标系）。**整号**标签页该占的地方。 */
  _contentBox() {
    return this._viewBounds(this.window.getContentBounds());
  }

  /**
   * 这个 tab **应该**占的那块地方 —— 几何判据的唯一出口。
   *
   * 弹窗（站点写了 width/height）按它自己请求的矩形，其余铺满内容区。
   * 每次都对着**当前**内容区重新夹一次：窗口缩小 / 底部横幅出现时浮层必须跟着挪位置
   * （否则它跑到窗口外，用户看到一个"打不开的弹窗"）；而窗口变大不把浮层放大回去 ——
   * 它请求的就是那个尺寸。
   *
   * 布局、`_auditLayout`、白屏自检的"该占多大"全都问这里。以前它们各抄一份
   * "整号内容区"，于是弹窗一定会被判成 layout_mismatch 并被"纠正"回整屏 ——
   * 那正是这次要修的形态，判据不能再分叉。
   */
  _expectedBounds(tabId, boxOverride) {
    const box = boxOverride || this._contentBox();
    const rect = (tabId === undefined || tabId === null) ? null : this._popupRects.get(tabId);
    if (!rect) return box;
    return popupGeometry.clampRect(rect, box) || box;
  }

  /** view -> tabId：布局那几条路只拿到视图，而几何判据按 tab 存。 */
  _tabIdForView(view) {
    for (const [id, v] of this.tabs) if (v === view) return id;
    return null;
  }

  /** 浮层**现在**占的那块地方（list_tabs 用）。问不到就回 null，不抛。 */
  _livePopupRect(view) {
    try { return view && view.getBounds() ? view.getBounds() : null; } catch (_) { return null; }
  }

  _layoutAllViews(bounds) {
    const box = this._viewBounds(bounds);
    // 背板按"整号内容区"摆，不按某个弹窗页的小矩形 —— 它是兜底画布，
    // 不是任何一页的替代。几何仍只有 _viewBounds 一个公式（别在这里抄第二份）。
    if (this._backdrop) {
      try { this._backdrop.setBounds(box); } catch (_) { /* 窗口正在销毁 */ }
    }
    for (const [id, view] of this.tabs) {
      view.setBounds(this._expectedBounds(id, box));
    }
  }

  /**
   * 注入"页面背板"：一层不透明 View，z 序固定在后台标签页之上、活动页之下。
   *
   * 这是结构性修复，不是给某次导航补重绘：活动页一帧不给时，合成器露出的是
   * 紧下面那张视图 —— 原来那就是用户上一个看的页面。现在那里永远是白板。
   * 没注入（单测/老入口）时行为与以前完全一致，不会让调用方必须传它。
   */
  setBackdropView(view) {
    this._backdrop = view || null;
    if (!this._backdrop || !this.window) return false;
    try {
      if (typeof this._backdrop.setBackgroundColor === 'function') this._backdrop.setBackgroundColor('#FFFFFF');
      this._backdrop.setBounds(this._contentBox());
    } catch (_) { /* 老内核没有这个 API / 窗口正在销毁 */ }
    attach(this.window, this._backdrop);
    if (this.activeTab !== null) this._raiseView(this._getView(this.activeTab));
    return true;
  }

  // === Tab management ===

  _getView(tabId) {
    return this.tabs.get(tabId);
  }

  // ==================================================================
  // Snapshot / Diff — make "act → read back → compare" a one-liner
  // ==================================================================
  //
  // Why this exists: the project's hard rule is that a write is only proven by
  // reading state back and comparing. Doing that by hand meant rewriting bespoke
  // comparison JS on every site (node counts, widget values, positions, edge
  // lists…), which is exactly where mistakes creep in — this session I twice
  // measured the wrong thing (serialized byte length, viewport deltas) and got
  // a confident false reading.
  //
  // Contract, deliberately narrow:
  //   ui.snapshot {js?, label?} → evaluate js (default: a site-agnostic
  //                                structural DOM summary), store, return id.
  //   ui.diff {snapshot, js?}   → re-evaluate and return a STRUCTURED diff:
  //                                added / removed / changed, each with a JSON
  //                                path and both values, so "it changed" is
  //                                provable rather than asserted.

  /**
   * Collect a snapshot value. `js` must be a JSON-serializable expression.
   * When omitted we use a structural DOM summary (role/label/value per element
   * at a stable path) — the most broadly useful default, needing no per-site
   * knowledge, which is the whole point of having a default.
   */
  _snapshotFrameIdentity(frame) {
    if (!frame || typeof frame !== 'object') return null;
    const frameTreeNodeId = Number(frame.frameTreeNodeId);
    const processId = Number(frame.processId);
    const routingId = Number(frame.routingId);
    const frameToken = frame.frameToken;
    if (!Number.isInteger(frameTreeNodeId) || !Number.isInteger(processId) ||
        !Number.isInteger(routingId) || typeof frameToken !== 'string' || !frameToken) return null;
    return { frameTreeNodeId, processId, routingId, frameToken };
  }

  _snapshotFrameIsCurrent(view, frame) {
    try {
      if (!view || !view.webContents || !frame || frame.detached) return false;
      const root = view.webContents.mainFrame;
      if (frame === root) return true;
      const frames = root && root.framesInSubtree;
      return !!(frames && Array.from(frames).includes(frame));
    } catch (e) {
      return false;
    }
  }

  _snapshotEnvelopeScript(expr) {
    return `(function () {
      try {
        var __value = (${expr});
        var __performance = window.performance;
        var __timeOrigin = Number(__performance && __performance.timeOrigin);
        return {
          __aiSnapshotEnvelope: 1,
          document: {
            url: String(window.location && window.location.href || ''),
            timeOrigin: isFinite(__timeOrigin) ? __timeOrigin : null
          },
          value: __value
        };
      } catch (e) {
        return { __aiSnapshotEnvelope: 1, __error: String(e && e.message || e).slice(0, 300) };
      }
    })()`;
  }

  async _collectSnapshot(js, tabId, frameRef = null, expectedScope = null, identityMismatchError = 'frame-stale') {
    const tid = tabId !== undefined && tabId !== null ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { error: 'no-such-tab', tab: tid };
    const root = view.webContents && view.webContents.mainFrame;
    if (!root) return { error: 'no-main-frame', tab: tid };

    let frame = root;
    if (frameRef) {
      try { frame = await this._owningFrame(view, frameRef); }
      catch (e) { return { error: 'frame_not_found: ' + String(e && e.message || e), tab: tid }; }
      if (!frame) return { error: 'frame_not_found: ' + String(frameRef), tab: tid };
    }
    if (!this._snapshotFrameIsCurrent(view, frame)) {
      return { error: frameRef ? 'frame_not_found: ' + String(frameRef) : 'frame-stale', tab: tid };
    }

    const identity = this._snapshotFrameIdentity(frame);
    if (!identity) return { error: 'frame-identity-unavailable', tab: tid };
    if (expectedScope && expectedScope.identity) {
      const keys = ['frameTreeNodeId', 'processId', 'routingId', 'frameToken'];
      const sameExpectedFrame = keys.every((key) => expectedScope.identity[key] === identity[key]);
      if (!sameExpectedFrame) return { error: identityMismatchError, tab: tid };
    }

    const expr = js && String(js).trim() ? String(js) : DEFAULT_SNAPSHOT_JS;
    let envelope;
    try {
      envelope = await frame.executeJavaScript(this._snapshotEnvelopeScript(expr));
    } catch (e) {
      return { error: 'frame-eval-failed: ' + (e && e.message ? e.message : String(e)), tab: tid };
    }
    if (!envelope || envelope.__aiSnapshotEnvelope !== 1) {
      return { error: 'snapshot-envelope-invalid', tab: tid };
    }
    if (envelope.__error) {
      return { error: 'snapshot-expression-threw: ' + envelope.__error, tab: tid };
    }

    const document = envelope.document;
    if (!document || typeof document.timeOrigin !== 'number' ||
        !Number.isFinite(document.timeOrigin)) {
      return { error: 'document-identity-unavailable', tab: tid };
    }
    if (!this._snapshotFrameIsCurrent(view, frame) ||
        JSON.stringify(this._snapshotFrameIdentity(frame)) !== JSON.stringify(identity)) {
      return { error: 'frame-stale', tab: tid };
    }

    return {
      tab: tid,
      value: envelope.value,
      frameScope: {
        frame_ref: frameRef || null,
        identity,
        document: {
          url: typeof document.url === 'string' ? document.url : null,
          timeOrigin: document.timeOrigin,
        },
      },
    };
  }

  async snapshot(params = {}) {
    const tid = params.tab !== undefined && params.tab !== null ? params.tab : this.activeTab;
    const frameRef = params.frame_ref === undefined || params.frame_ref === null
      ? null : String(params.frame_ref).trim();
    if (params.frame_ref !== undefined && params.frame_ref !== null && !frameRef) {
      return { ok: false, error: 'invalid-frame-ref', tab: tid };
    }
    const r = await this._collectSnapshot(params.js, tid, frameRef);
    if (r.error) return { ok: false, error: r.error, tab: r.tab };
    const id = 'snap-' + (++this._snapshotSeq);
    const entry = {
      tab: tid,
      js: params.js || null,
      value: r.value,
      frameScope: r.frameScope,
      at: new Date().toISOString(),
    };
    this._snapshots.set(id, entry);
    this._evictSnapshots();
    return {
      ok: true,
      snapshot: id,
      tab: tid,
      frame_ref: frameRef,
      at: entry.at,
      label: params.label || null,
      bytes: safeByteLength(r.value),
      preview: previewOf(r.value),
    };
  }

  async diff(params = {}) {
    const id = params.snapshot;
    if (!id) return { ok: false, error: 'missing-snapshot', hint: 'call ui.snapshot first, pass its id here' };
    const base = this._snapshots.get(id);
    if (!base) return { ok: false, error: 'unknown-snapshot', snapshot: id };
    // A snapshot is bound to the tab it came from: diffing across tabs would
    // compare unrelated pages and report a wall of spurious changes.
    const tid = params.tab !== undefined && params.tab !== null ? params.tab : base.tab;
    if (tid !== base.tab) {
      return { ok: false, error: 'tab-mismatch', snapshot: id, snapshot_tab: base.tab, requested_tab: tid };
    }
    const baseScope = base.frameScope;
    if (!baseScope || !baseScope.identity || !baseScope.document) {
      return { ok: false, error: 'snapshot-frame-scope-missing', snapshot: id };
    }
    const explicitFrameRef = params.frame_ref !== undefined && params.frame_ref !== null;
    const frameRef = explicitFrameRef ? String(params.frame_ref).trim() : baseScope.frame_ref;
    if (explicitFrameRef && !frameRef) return { ok: false, error: 'invalid-frame-ref', tab: tid };

    const differentRequestedRef = explicitFrameRef && frameRef !== baseScope.frame_ref;
    const now = await this._collectSnapshot(
      params.js || base.js,
      tid,
      frameRef || null,
      baseScope,
      differentRequestedRef ? 'frame-mismatch' : 'frame-stale'
    );
    if (now.error) {
      if (baseScope.frame_ref && /^frame_not_found:/.test(now.error)) {
        return { ok: false, error: 'frame-stale', snapshot: id, tab: tid };
      }
      return { ok: false, error: now.error, tab: tid };
    }

    const identityKeys = ['frameTreeNodeId', 'processId', 'routingId', 'frameToken'];
    const sameFrame = identityKeys.every((key) =>
      baseScope.identity[key] === now.frameScope.identity[key]
    );
    if (!sameFrame) {
      return { ok: false, error: differentRequestedRef ? 'frame-mismatch' : 'frame-stale', snapshot: id, tab: tid };
    }
    if (baseScope.document.timeOrigin !== now.frameScope.document.timeOrigin) {
      return { ok: false, error: 'frame-document-mismatch', snapshot: id, tab: tid };
    }

    const d = diffValues(base.value, now.value);
    const result = {
      ok: true,
      snapshot: id,
      tab: tid,
      changed: d.hasChanges,
      // An explicit verdict so callers never have to infer "nothing happened"
      // from an array they might have built wrong.
      verdict: d.hasChanges ? 'changed' : 'unchanged',
      counts: { added: d.added.length, removed: d.removed.length, changed: d.changed.length },
      added: d.added,
      removed: d.removed,
      changed_paths: d.changed,
      truncation: d.dropped ? { limit: DIFF_MAX_ENTRIES, dropped: d.dropped } : null,
    };
    // Chaining: re-arm the baseline so a caller can loop "assert no change"
    // over many steps without re-snapshotting each time.
    if (params.rearm) {
      this._snapshots.set(id, { ...base, value: now.value, at: new Date().toISOString() });
      result.rearmed = true;
    }
    if (params.forget) { this._snapshots.delete(id); result.forgotten = true; }
    // Touch: Map iteration order is insertion order, so re-inserting a used
    // baseline moves it to the back and makes eviction least-recently-USED
    // rather than least-recently-created. A baseline an agent keeps diffing
    // must not be evicted while an untouched one taken later survives.
    if (!result.forgotten && this._snapshots.has(id)) {
      const cur = this._snapshots.get(id);
      this._snapshots.delete(id);
      this._snapshots.set(id, cur);
    }
    return result;
  }

  /**
   * Bound the snapshot store. Until this existed, nothing but an explicit
   * `forget` ever removed a baseline: a long agent session accumulated every
   * snapshot it had ever taken, each holding a full page snapshot (the default
   * one carries the whole page's text — hundreds of KB on a real page).
   * Eviction is least-recently-used, because diff() re-inserts a baseline it
   * touches.
   */
  _evictSnapshots() {
    return evictOldest(this._snapshots);
  }

  /**
   * Probe what this page affords, and which route an agent should take.
   * Thin wrapper so the WS/MCP layers don't need to know the implementation.
   */
  async capabilities(opts = {}) {
    return probeCapabilities(this, opts);
  }

  /**
   * ui.app_model —— 「这个画布应用的对象模型在哪、里面有什么」。
   *
   * capabilities 回答"走哪条路"，但它扫的是 **window 上的对象**。两次实测
   * （suxieban / yunser）证明这条路会给出**假阴性**：实例在闭包里，window 上
   * 只有库本身或构造器，于是探针报"no app object on window"，agent 据此降级
   * 成"只能帧指纹"，而站点其实有完整的 getObjects / toJSON / loadFromJSON。
   *
   * 这里补的是那一步：按库指纹认库 → 在原型上挂只记 this 的 tee → 派发一条
   * 合成 mousemove 让页面自己走一趟 → 拿到实例再读。读取只调 getter，写入不封装
   * （写法每库都不同，强行统一只会造出第二个"广告了却没有实现"的契约）。
   */
  async appModel(opts = {}) {
    const tid = opts.tab !== undefined && opts.tab !== null ? opts.tab : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { ok: false, error: 'no-such-tab', tab: tid };
    let raw;
    try {
      raw = await this.evaluate(buildAppModelSource({ maxItems: opts.max_items }), tid, { frameRef: opts.frame_ref || undefined });
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e), tab: tid };
    }
    const out = summarizeAppModel(raw, { include_items: opts.include_items });
    return {
      ...out,
      tab: tid,
      url: view.webContents.getURL(),
      // 这一步是给调用方判断"要不要相信 read_expr"的：
      // 钩子和实例引用都活在当前文档里，导航之后照抄上一条 read_expr 只会拿到 null。
      read_expr_scope: opts.frame_ref ? 'current frame document only' : 'current document only',
      ...(opts.frame_ref ? { frame_ref: String(opts.frame_ref) } : {}),
    };
  }

  /**
   * ui.downloads —— agent 问"我刚才点导出，文件在哪儿"。
   *
   * 为什么必须是独立查询而不是塞进 ui.act 的返回值：下载是异步的，click 返回时
   * 它往往还没开始（站点常先发一个 XHR 再触发下载）。塞进去会让 agent 在错的
   * 时间点看到一个空列表，然后以为没触发。
   */
  downloads(params = {}) {
    const tid = params.tab !== undefined && params.tab !== null ? params.tab : this.activeTab;
    const r = this.downloadMonitor.list(tid);
    return {
      ...r,
      tab: tid,
      // 只把 completed 的算作"可用"，并明确告诉 agent 其余的状态 ——
      // 一个 interrupted 的记录不代表文件存在。
      ready: (r.downloads || []).filter((d) => d.state === 'completed'),
      note: 'only state=completed entries have a file on disk; check .path',
    };
  }

  /** 用户打开统一下载管理页；它是一个普通内部标签页，不依赖任何站点。 */
  openDownloadsManager() {
    for (const [tabId, view] of this.tabs) {
      if (!isAlive(view)) continue;
      try {
        if ((view.webContents.getURL() || '').includes('/renderer/downloads_manager.html')) {
          this.setActive(tabId);
          return tabId;
        }
      } catch {}
    }
    const pagePath = path.join(__dirname, '../renderer/downloads_manager.html');
    const target = placeholder.fileUrlWithQuery(pagePath, {});
    return target ? this.newTab(target) : null;
  }

  /** 下载发生变化时只推给内部下载页，不轮询、不向站点暴露浏览器接口。 */
  _onDownloadChanged(change) {
    for (const view of this.tabs.values()) {
      if (!isAlive(view)) continue;
      try {
        if ((view.webContents.getURL() || '').includes('/renderer/downloads_manager.html')) {
          view.webContents.send('dl:updated', change);
        }
      } catch {}
    }
    try {
      if (typeof this.onDownloadChange === 'function') this.onDownloadChange(change);
    } catch {}
  }

  /**
   * 下载开始了 —— 如果"这个 tab 就是为它而开的"，当场把它换成结果页。
   *
   * 事故现场（2026-10-27，省级教师继续教育平台"证书下载"）：站点用新标签打开
   * `.../xxx.png`，服务端带 `Content-Disposition: attachment`，于是 Electron
   * 把它当下载 —— **导航永远不会提交**，那个标签页停在 loading.html 上：
   * 一句「正在打开…」+ 一坨 URL，永远不变。文件其实已经落盘，但界面上
   * 没有任何回执，人的判断只能是"卡住了"。
   *
   * 判据是"这个 tab 还停在占位页"：说明它没有真正的页面可丢，接管它没有任何
   * 代价。反过来，页面里点"导出 CSV"那种下载，tab 上是真实页面，绝不能动。
   */
  _onDownloadStarted(rec, tabId) {
    try {
      if (tabId === undefined || tabId === null || !rec) return;
      const view = this.tabs.get(tabId);
      if (!isAlive(view)) return;
      // 只接管标签页的首次主文档导航：页面尚未提交时 Electron 可能直接
      // 触发 will-download（Content-Disposition: attachment），根本不会有
      // loading.html，也不会有 did-navigate。页面一旦提交，监听器就清除此标记，
      // 所以网页内部导出 CSV/PDF 不会覆盖当前页面。
      if (!this._initialNavigationTabs.has(tabId)) return;
      this._initialNavigationTabs.delete(tabId);
      // 让这条 will-download 先走完，再切页面：避免和刚刚被取消的导航抢加载。
      setImmediate(() => {
        try {
          if (!isAlive(view)) return;
          this.showDownloadResult(tabId, rec);
        } catch (_) { /* 结果页只是"有回执"，失败不该影响下载本身 */ }
      });
    } catch (_) { /* 同上 */ }
  }

  /** 把一个 tab 换成"下载结果"页（文件名/大小/缩略图/打开/在文件夹中显示）。 */
  showDownloadResult(tabId, rec) {
    const view = this.tabs.get(tabId);
    if (!isAlive(view)) return false;
    const pagePath = path.join(__dirname, '../renderer/download.html');
    // 一律走 shared/placeholder.cjs 的构造器：手拼 'file://' + path 在打包后
    // （/Applications/AI Browser.app 含空格）加载不出来。
    const target = placeholder.fileUrlWithQuery(pagePath, {
      id: rec.id || '',
      name: rec.filename || 'download',
      path: rec.path || '',
      mime: rec.mime || '',
      size: String(rec.total_bytes || 0),
      url: rec.url || '',
    });
    if (!target) return false;
    view.webContents.loadURL(target).catch(() => {});
    return true;
  }

  /**
   * 工具条上的「下载」按钮：把当前页（一份被救回来的图片/视频/PDF）存到下载目录。
   *
   * 走 `downloadURL` 而不是自己 fetch：用的是同一个 session，站点的 Cookie /
   * Referer / 临时签名全部照旧，也就不会出现"浏览器里能看、下载下来是 403 页面"。
   */
  downloadCurrent(tabId) {
    const id = tabId === undefined || tabId === null ? this.activeTab : tabId;
    const view = this.tabs.get(id);
    if (!isAlive(view)) return { ok: false, error: 'no such tab' };
    const cur = view.webContents.getURL() || '';
    const rec = this.mediaInline.recordOf(id, cur);
    const url = rec ? rec.url : cur;
    if (!/^https?:/i.test(url)) return { ok: false, error: 'not an http(s) page: ' + url };
    try {
      view.webContents.downloadURL(url);
      return { ok: true, tab: id, url, note: 'check ui.downloads / the toolbar receipt for the path' };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  }

  /** 当前页是不是一份"被救回来的"可显示文档（要显示下载按钮）。 */
  mediaDocOf(tabId) {
    const id = tabId === undefined || tabId === null ? this.activeTab : tabId;
    const view = this.tabs.get(id);
    if (!isAlive(view)) return null;
    try {
      return this.mediaInline.recordOf(id, view.webContents.getURL() || '');
    } catch (_) {
      return null;
    }
  }

  _sendToView(tabId, channel, payload) {
    const view = this._getView(tabId);
    if (!view) return false;
    view.webContents.send(channel, payload);
    return true;
  }

  /**
   * 导航。返回 `{ok:true}` 或 `{ok:false,error}` —— 成功时形状与旧的布尔透出一致
   * （外部调用方读 `.ok` 不受影响），失败时多带一个原因：否则 agent 只拿到
   * `ok:false`，没有任何线索判断该重试还是该换 URL。
   *
   * loadURL 挂在 did-finish-load 上，而"永不触发 did-finish-load 的页面"是存在的
   * （挂起的连接、不结束的加载）。这与 ui.act 是同一类故障：await 一个可能不返回的
   * 东西。所以同样套 deadline。
   */
  async navigate(url, tabId, opts = {}) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { ok: false, error: 'Tab not found' };
    this.touchTab(tid);
    // 一旦有人在这一页上导航过，它就不再是"还没人动过的启动页"了 —— 新标签页
    // 也就不该再顶替它（否则 agent 每开一页都把上一页顶掉，等于一直抢视野）。
    this._spendStartupPrivilege();
    const w = navWait.normalizeWaitUntil(opts.waitUntil);
    if (w.error) return { ok: false, error: w.error, wait_until_valid: navWait.LEVELS };
    const waitUntil = w.value;
    this._axDiffCache.delete(tid); // fresh page → drop stale incremental snapshot
    const wc = view.webContents;
    // loadURL resolves at did-finish-load, which is exactly when the old
    // pixels may still be on screen — repaint here as well as from the event
    // hooks, so a programmatic navigate never depends on hook timing.
    //
    // 失败时的返回值要说清楚**发生了什么**，而不是笼统的 ok:false。因为
    // did-fail-load 现在会把页面换成我们自己的错误页（见
    // _attachLoadFailureHooks），那次 loadURL(error_page) 会以 ERR_ABORTED
    // 打断当前这次 loadURL 的 Promise —— 如果不区分，agent 收到的就是
    // {ok:false, error:"ERR_ABORTED (-3) loading 'file://.../error_page.html'"}，
    // 它会以为自己的导航请求坏了，而实际上错误页已经接管、信息全在那儿。
    const pending = wc.loadURL(url);
    // 导航状态机也在这里维护：此前只有 new_tab 的占位流程会写 _tabNavState，
    // 于是 ui.navigate 期间 list_tabs 一直报 'ready' —— agent 看到 ready 就去
    // 读树/截图，拿到的是旧页面或半张页面，然后开始"重试"。
    this._tabNavState.set(tid, 'loading');
    // 记录 pending URL：在加载窗口期地址栏应显示用户输入的目标 URL，
    // 而不是 wc.getURL() 返回的上一个页面的 URL。
    this._pendingNavUrl.set(tid, url);
    const markReady = () => {
      if (this._tabNavState.get(tid) === 'loading') this._tabNavState.set(tid, 'ready');
      this._pendingNavUrl.delete(tid);
      // 旧合成表面残留只在**显式开了 hard 热路径重绘**时才在这里处理：
      // 默认关，因为 1px 微调会重排两次，而导航是最高频的路径（判据与代价见
      // _hotRepaintHard / _forceRepaint，回归钉子是 e2e/layout_ws 的 G4/G5）。
      if (this._hotRepaintHard() && tid === this.activeTab) {
        const v = this._getView(tid);
        if (v && isAlive(v)) this._forceRepaint(v, { hard: true });
      }
    };
    wc.once('did-finish-load', markReady);
    wc.once('did-fail-load', markReady);
    setTimeout(markReady, 20000).unref?.();
    // commit / domcontentloaded 会**提前**返回；之后这个 Promise 仍可能 reject
    // （错误页接管、用户中止）。不接住就是 unhandledRejection，会把整个进程
    // 的日志淹掉。错误本身在返回结果里另行汇报。
    pending.catch(() => {});

    try {
      if (waitUntil === 'load') {
        await withDeadline(pending, 30000, 'navigate');
      } else {
        // 事件驱动，不等 did-finish-load。与 loadURL 自身的结果赛跑：同文档
        // 导航（#hash、history.pushState）不会 fire did-navigate，但那类导航
        // 的 loadURL 会立刻 resolve —— 不赛跑就会白等一整个 deadline。
        await withDeadline(Promise.race([
          this._waitForNavStep(wc, waitUntil, url),
          pending.then(() => ({ at: 'resolved' }), () => ({ at: 'resolved' })),
        ]), waitUntil === 'commit' ? 15000 : 20000, 'navigate');
      }
    } catch (e) {
      return this._navigateFailure(e, view, tid, waitUntil);
    }
    // 这里**不做**重绘（2026-10-25 修）。以前每次 navigate 结束都调 repaint()，
    // 而 repaint() 走 webContents.invalidate() —— 在新页面刚出现的那一刻强制整页
    // 重栅格化，合成器会先把画面按初始尺寸画一遍再缩放，用户看到的就是
    // "先缩成一小块、闪一下、然后正常"。导航本身会正常出帧，不需要我们推。
    if (waitUntil === 'load') return { ok: true, waited_for: 'load' };
    // load 还没来是**正常**的（SPA 本来就不 fire load）。如实说明，并给出
    // 下一步：调用方需要等某个具体内容时该用 ui.wait，而不是等 load。
    const stillLoading = typeof wc.isLoading === 'function' ? !!wc.isLoading() : false;
    return {
      ok: true,
      waited_for: waitUntil,
      url: wc.getURL(),
      load_pending: stillLoading,
      hint: stillLoading
        ? 'returned at ' + waitUntil + ' — the load event has not fired (normal for SPAs); the page is usable now. Wait for specific content with ui.wait, not for load.'
        : null,
    };
  }

  /**
   * 这一页"正在打开的地址"（还没 commit 的导航目标）；没有在加载就返回 null。
   *
   * 为什么需要它：Chromium 的 `webContents.getURL()` 只返回**已 commit** 的地址，
   * `loadURL` 发出去到 commit 之前返回的仍是上一页。人敲回车时地址栏先 `blur()`
   * 再发 `nav:go`，于是这几百毫秒里推过来的还是旧地址 —— 人看到的形态是
   * "输入 github.com，地址栏闪回 baidu"（2026-11-01）。
   *
   * 只在 `state === 'loading'` 期间返回：那条状态机的写入方就是发起导航的地方，
   * 所以"有 pending 且仍在 loading"是同一个事实的两个面，不会出现"页面上停着
   * 一个永远不加载的地址还挂在栏上"。
   */
  pendingNavUrl(tabId) {
    const tid = tabId === undefined || tabId === null ? this.activeTab : tabId;
    if (this._tabNavState.get(tid) !== 'loading') return null;
    return this._pendingNavUrl.get(tid) || null;
  }

  /**
   * 高频路径（导航完成 / 切标签页 / 窗口重新可见）要不要用 hard 重绘。
   *
   * 默认 **false**：2026-10-25 用户报"一闪一闪、大一下小一下"，根因就是 1px 微调
   * 必然触发两次重排；这套当时被从高频路径撤掉，并由 e2e/layout_ws 的 G4/G5 钉成
   * 不变量（导航路径一次重绘都不许挂）。
   * 但另有一类真实反馈：切回标签页 / 导航完成后屏幕上是**上一页**的像素（透明背景
   * 的登录浮层透出旧页面），那只有重新栅格化才能治。两者是同一枚硬币的两面，
   * 所以不替用户决定，交给开关：
   *   AI_BROWSER_HOT_REPAINT=hard  这三条路径改走 hard（优先消除旧画面，代价是跳）
   *   其它/不设置                    保持现状（不抽搐，旧画面由白屏自检阶梯兜底）
   */
  _hotRepaintHard() {
    return String(process.env.AI_BROWSER_HOT_REPAINT || '').trim().toLowerCase() === 'hard';
  }

  /** 给 index.js 的窗口事件重绘用：同一条开关，两处判据不许分叉。 */
  hotRepaintOpts() {
    return this._hotRepaintHard() ? { hard: true } : {};
  }

  // commit / domcontentloaded 的事件等待。只认主帧：子帧导航不改变"这个 tab 到了
  // 没有"。任一事件先到就 resolve；did-fail-load 立刻 reject（错误页逻辑在外层）。
  //
  // 两个必须忽略的迟到事件（都实测踩到过）：
  //   -3 ERR_ABORTED：上一次导航被这次导航打断，这是**正常**的取代，不是失败。
  //      不忽略的话，连续两次 navigate 的第二跳稳定被报成 "did-fail-load -3"。
  //   failedUrl ≠ 本次目标：上一轮导航的迟到事件。它描述的不是我们等的东西。
  _waitForNavStep(wc, step, expectedUrl) {
    const norm = (u) => String(u || '').split('#')[0];
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        wc.removeListener('did-navigate', onCommit);
        wc.removeListener('dom-ready', onDom);
        wc.removeListener('did-fail-load', onFail);
      };
      const onCommit = () => {
        if (step !== 'commit') return; // domcontentloaded 还要再等一步
        cleanup();
        resolve({ at: 'commit' });
      };
      const onDom = () => { cleanup(); resolve({ at: 'domcontentloaded' }); };
      const onFail = (_e, code, desc, failedUrl, isMainFrame) => {
        if (isMainFrame === false) return;
        if (code === -3) return; // 被新的导航取代（见上）
        if (expectedUrl && failedUrl && norm(failedUrl) !== norm(expectedUrl)) return;
        cleanup();
        reject(Object.assign(new Error('did-fail-load ' + code + ' ' + desc), { __navFail: true }));
      };
      wc.once('did-navigate', onCommit);
      wc.once('dom-ready', onDom);
      wc.once('did-fail-load', onFail);
    });
  }

  _navigateFailure(e, view, tid, waitUntil) {
    const msg = String((e && e.message) || e);
    // 错误页已接管：这不是调用方的错，是目标站点不可达。
    // 两个判据（都不可省）：_failureGuard 里还有这个 tab（错误页刚加载、
    // did-finish-load 还没来清标记），或者当前 URL 已经是我们的错误页。
    const onErrorPage = String(view.webContents.getURL() || '').indexOf('error_page.html') >= 0;
    if ((this._failureGuard && this._failureGuard.has(tid)) || onErrorPage) {
      return {
        ok: false,
        error: msg,
        error_page: true,
        hint: '目标站点加载失败，已显示错误页（可重试 / 改网址）。'
          + ' 失败详情在页面里，用 ui.get_tree 或 ui.evaluate 读取。',
      };
    }
    if (e && e.__deadline) {
      return {
        ok: false,
        error: `${e.message} — navigation did not reach "${waitUntil}" in time; the page may still be loading in the background`,
        waited_for: waitUntil,
        hint: 'If the page is a SPA that never fires load, use wait_until:"domcontentloaded" or "commit". '
          + 'If the tab is stuck altogether, rebuild it: ui.close_tab + ui.new_tab.',
      };
    }
    return { ok: false, error: msg.slice(0, 300), waited_for: waitUntil };
  }

  /**
   * @param {boolean} focusedOnly  只返回焦点子树（见 shared/tree_focus.cjs）
   * @param {number} [tabId]
   * @param {{subset?: 'interactive'|'full'}} [opts]  剪枝选项。此前 subset/mode
   *   只在 ax:true 分支生效，默认读法**静默忽略** —— 调用方以为省了 token。
   */
  async getTree(focusedOnly = false, tabId, opts = {}) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { tree: null, context: null };
    const observationState = this._observationState(tid, view, true);
    // Preserve the legacy synchronous IPC-send point for pages whose watcher
    // is not ready yet. Once ready, flush queued MutationObserver records first.
    if (observationState && observationState.watcherReady) await this._flushObservationWatcher(tid);

    let res;
    try {
      res = await new Promise((resolve, reject) => {
        const id = ++this._requestId;
        this._pendingRequests.set(id, { resolve, reject, tabId: tid, kind: 'tree' });
        view.webContents.send('ai:extract', { focusedOnly, id });
        setTimeout(() => {
          if (this._pendingRequests.has(id)) {
            this._pendingRequests.delete(id);
            // ER-008：请求级超时带**稳定理由码**。此时没有任何桥回执 —— 不存在
            // 可挂 context.sources 的响应对象，公开 wait/auth 调用方按各自的
            // 不可用形状翻译这个错误（closed reason code，不是异常原文）。
            const err = new Error('getTree timeout');
            err.reason_code = 'deadline_exceeded';
            reject(err);
          }
        }, 5000);
      });
    } catch (e) {
      // 非截止的拒绝 = IPC 层失败 → 统一映射 ipc_error（封闭词表；异常原文
      // 不进公开载荷，只随错误对象留在调用栈里）。
      if (!(e && e.reason_code)) e.reason_code = 'ipc_error';
      throw e;
    }
    // ER-008：剥掉桥的内部 read_observation DTO。PageManager 是公开
    // context.sources 的唯一写入者 —— DTO 里的采集结局在此换算成 sources，
    // 绝不原样透给调用方。缺 DTO 的载荷（测试/mock 注入的旧形状）按载荷形状
    // 兼容推导：有 tree/context 就算对应来源 complete。
    const obs = (res && res.__read_observation) || null;
    if (res) delete res.__read_observation;
    const treeOutcome = obs ? obs.tree : {
      status: (res && res.tree) ? AX_SOURCE_STATUSES.COMPLETE : AX_SOURCE_STATUSES.FAILED,
      reason_code: (res && res.tree) ? null : 'bridge_read_error',
    };
    const domContextOutcome = obs ? obs.dom_context : {
      status: (res && res.context) ? AX_SOURCE_STATUSES.COMPLETE : AX_SOURCE_STATUSES.FAILED,
      reason_code: (res && res.context) ? null : 'bridge_read_error',
    };
    if (res && res.context) this._materializeDomSources(res.context, treeOutcome, domContextOutcome);
    // 截断的 node.value 带内部字段 value_fetch_ref —— 展开成含实际 tab 的
    // value_fetch（mcp/ws 两种可直接执行的调用提示），再删掉内部字段。
    if (res && res.tree) expandValueFetchTree(res.tree, tid);
    // P1-1：页面有可见的跨进程子帧时，自动把子帧内容合并进默认树。
    // 此前这条通路只在 ax:true 下存在，而**没有任何地方告诉调用方 ax:true
    // 的存在** —— B站图文编辑器（正文在 OOPIF 里）因此隐形了两小时，agent
    // 得出"编辑器没加载"的错误结论。现在默认读法自己补上这一步。
    // ER-008：返回值是私有 wrapper {frames, frame_coverage} —— 帧分母聚合
    // 与合并记录分开携带，绝不进公开回执。
    const frameStage = await this._autoMergeOpaqueFrames(res, tid);
    // 「这棵树读到了多少页面文字」—— 与 frame_hints 的 text_coverage（只看帧）
    // 互补：那个回答"帧读够了吗"，这个回答"整页读够了吗"。
    // 事故里 27 个节点、正文 0 字的页面，两个数字都会报警，而此前一个都没有。
    this._annotateCoverage(res, frameStage.frames, { frameCoverage: frameStage.frame_coverage });
    // 记下"这一版树里有哪些 ref"。之后 act 报 target_not_found 时，靠它区分
    // 「ref 过期了」（页面变过，重读树即可）和「ref 从来没对过」（改传参）。
    // 见 shared/ref_epoch.js 顶部注释。
    this._noteTreeRefs(tid, res && res.tree);
    // 多编辑器的消歧索引（见 shared/editors_probe.js）。AX 路径的树根已经带
    // `editors`，这里只补默认路径；focused_only 的子树没有"整页有哪几个编辑区"
    // 这层语义，跳过。
    if (res && res.tree && !res.tree.editors && !focusedOnly) {
      const idx = await this._editorsIndex(tid, res.tree);
      if (idx) res.tree.editors = idx;
    }
    // subset:'interactive' —— 用 shared pruneInteractiveTree 做中性剪枝（不带
    // AX row-label policy）；保留 || res.tree fallback：剪完为 null 时还原原树。
    // AX 路径在 _finishAxTree 继续走 axExtractor.filterInteractive（AX wrapper）。
    if (res && res.tree && opts && opts.subset === 'interactive') {
      res.tree = pruneInteractiveTree(res.tree) || res.tree;
    }
    // focused_only —— 真正的裁剪在这里（抽取器不认这个参数，见 shared/tree_focus.cjs）
    if (focusedOnly && res) {
      const f = treeFocus.focusOnly(res.tree);
      res.tree = f.tree;
      if (!f.tree) {
        // 没有焦点就把话说清楚：调用方不能把"焦点不在页面上"当成"页面是空的"。
        res.context = { ...(res.context || {}), focused_only: { found: false, hint: 'No element has focus on this page. Click into a field first, or read without focused_only.' } };
      }
    }
    if (!focusedOnly) this._attachObservation(res, tid, view, { projection: 'dom:' + String(opts.subset || 'full') });
    return res;
  }

  /**
   * 扫一遍页面上的可编辑区，按面积给出 primary。
   * 失败静默返回 null —— 消歧索引是**增强**，读不到不该让 get_tree 失败。
   */
  async _editorsIndex(tid, tree) {
    const view = this._getView(tid);
    if (!view) return null;
    let rows = null;
    try {
      const d = view.webContents.debugger;
      if (!d || typeof d.isAttached !== 'function' || !d.isAttached()) return null;
      const r = await d.sendCommand('Runtime.evaluate', {
        expression: editorsProbe.EDITORS_PROBE_JS,
        returnByValue: true,
      });
      rows = r && r.result && r.result.value;
    } catch (_e) {
      return null;
    }
    const known = new Set();
    const walk = (n) => {
      if (!n) return;
      if (n.id) known.add(n.id);
      for (const c of n.children || []) walk(c);
    };
    walk(tree);
    return editorsProbe.buildEditorsIndex(rows, known);
  }

  /** per-tab 的 ref 版本追踪器（懒建，避免动构造函数）。 */
  _refTracker(tid) {
    if (!this._refTrackers) this._refTrackers = new Map();
    let t = this._refTrackers.get(tid);
    if (!t) { t = newTracker(); this._refTrackers.set(tid, t); }
    return t;
  }

  _noteTreeRefs(tid, tree) {
    if (!tree) return;
    try { noteTree(this._refTracker(tid), tree); } catch (_) { /* 追踪失败绝不影响读树 */ }
  }

  // 把跨进程子帧的内容读出来、合并进默认（DOM）树。轻量：只读子帧，
  // 不重建主树，所以默认树的形状/id 全部保持原样。
  // 三种结局都写进 context.frame_hints（见 shared/frame_probe.describeAutoAx）：
  // merged / no-new-content / failed+reason。调用方必须能区分"已尽力"和
  // "还有一条没走过的路"。
  async _autoMergeOpaqueFrames(res, tid) {
    // ER-008：返回私有 wrapper { frames, frame_coverage } —— 只喂给 getTree /
    // _annotateCoverage，绝不出现在公开回执里。frame_coverage 来自
    // _frameCoverageByResult 这个 WeakMap sidecar（键 = _readOopifFrames 的
    // 确切返回对象）。任何 stage 旁路（树缺失/已合并/摘要无效/视图消失/致命
    // 异常）一律未知 —— 唯一的已知零例外：**完整**摘要 visible_count===0。
    const UNKNOWN = () => ({ known: false, text_chars: null });
    try {
      if (!res || !res.tree || !res.context) return { frames: [], frame_coverage: UNKNOWN() };
      if (res.tree.__oopif_merged) return { frames: [], frame_coverage: UNKNOWN() }; // 幂等：合并过的树不重复做；无同源采集的聚合不可信
      const summary = res.context.cross_process_frames;
      if (!frameProbe.shouldAutoAx(summary)) {
        // ER-008：完整 DOM 摘要说 visible_count===0 → 帧树成功枚举且零帧 → 已知零。
        // 摘要缺失/形状坏 ≠ 零帧的证据 → 未知。
        const knownZero = !!(summary && typeof summary === 'object'
          && typeof summary.visible_count === 'number' && summary.visible_count === 0);
        return { frames: [], frame_coverage: knownZero ? { known: true, text_chars: 0 } : UNKNOWN() };
      }
      const view = this._getView(tid);
      if (!view) return { frames: [], frame_coverage: UNKNOWN() };
      // ER-007：这里不再套外层 withDeadline。_readOopifFrames 是共享 15s
      // 预算的唯一持有者（per-call content/context deadline）；外层整体超时
      // 有两个真实害处：把已经完成的帧结果整个丢掉、把临近截止的 context
      // 调用拒第二次。普通 per-frame 超时/失败在 ledger 里如实入账，
      // 不会走到下面的 catch —— auto_ax='failed' 只留给意外致命异常。
      const result = await this._readOopifFrames(view, tid);
      // 与 AX 路径共用唯一 record/ledger 归一化入口。树合并、上下文合并、
      // frame_hints 与 coverage 全部只消费这份 canonical result；不再把 raw
      // result.frames 直接喂给 mergeFrameTrees。
      const normalized = frameProbe.normalizeFrameStageRecords(result);
      const stageResult = normalized.result;
      let frames = normalized.frames;
      let frameCoverage = normalized.coherent
        ? (this._frameCoverageByResult.get(result) || UNKNOWN())
        : UNKNOWN();
      let treeMergeFailed = false;
      let contextMergeFailed = false;
      if (frames.length) {
        let candidate = null;
        try { candidate = mergeFrameTrees(res.tree, frames); }
        catch (_) { treeMergeFailed = true; }
        if (!treeMergeFailed) {
          res.tree = candidate;
          res.tree.__oopif_merged = true;
          try {
            // 子帧里的必填提示 / 校验错误也一并合进 context；它失败不能回滚树合并。
            const mergedCtx = frameProbe.mergeFrameContext(res.context, frames);
            if (mergedCtx) Object.assign(res.context, mergedCtx);
          } catch (_) { contextMergeFailed = true; }
        }
      }
      if (treeMergeFailed) {
        frames = [];
        frameCoverage = UNKNOWN();
      }
      // 即使没有任何 record 被合并，归一化 ledger 仍会在 frame_hints 明确显示
      // invalid_result / failed / empty 等原因；auto_ax 只描述树合并是否完成。
      let hints;
      try { hints = this._frameHints(stageResult, frames); }
      catch (_) { hints = { auto_ax: 'failed', reason: 'frame-hints-assembly-failed', frame_stage: 'failed' }; }
      if (treeMergeFailed) hints = { ...hints, auto_ax: 'failed', reason: 'frame-tree-merge-failed', tree_merge: 'failed' };
      if (contextMergeFailed) hints = { ...hints, frame_context_merge: 'failed' };
      res.context.frame_hints = hints;
      // 返回帧记录：文字覆盖率只数真正合并进返回树的 records。
      return { frames, frame_coverage: frameCoverage };
    } catch (e) {
      // 自动合并失败绝不拖垮主读法：默认树照常返回，只在 hints 里说明原因。
      // 这一层现在只接"逃出私有结果路径"的意外致命异常（ER-007）。
      // ER-008：致命异常没有 typed result → 无 sidecar → 帧贡献未知。
      if (res && res.context) {
        res.context.frame_hints = frameProbe.describeAutoAx({
          error: (e && e.message) || String(e),
        });
      }
      return { frames: [], frame_coverage: UNKNOWN() };
    }
  }

  /**
   * frame_hints 的组装：legacy auto_ax 投影 + ER-007 增量聚合字段。
   *
   * 两把尺各管各的：describeAutoAx 只回答 legacy 的三值问题（merged /
   * no-new-content / failed），aggregateFrameStage 从 ledger 回答"每个帧到底
   * 怎么样了"。read_status 永远不从 auto_ax 反推 —— 两条口径混在一把尺上，
   * 调用方就没法核对。
   */
  _frameHints(result, frames) {
    const legacy = frameProbe.describeAutoAx({
      merged: !!(frames && frames.length),
      framesRead: (frames || []).length,
      // 测量值：光说 merged 等于只说"我试过了"。见 frame_probe.summarizeFrameRead。
      summary: frameProbe.summarizeFrameRead(frames || []),
    });
    return { ...legacy, ...frameProbe.aggregateFrameStage(result) };
  }

  /**
   * ER-008：把桥的内部采集结局换算成唯一的公开 context.sources（DOM 读法）。
   *
   * fields/stats_fields 是**来源观察集**：complete 时精确列出全部 12 字段/9
   * 统计（包括成功观察到 null/[] 的字段），失败/超时/未请求时空。merged_*
   * 只属于 AX 补全，DOM 读法恒为空数组。read_ok/read_error 是 legacy DOM-only
   * 兼容投影：true 仅当树与 DOM 上下文都 complete；桥声明的失败投影成有界的
   * 固定字符串（'tree-read-failed' 优先于 'context-read-failed'），异常原文
   * 一个字都不进公开载荷。请求级超时/IPC 错误没有响应对象，走不到这里。
   */
  _materializeDomSources(ctx, treeOutcome, domContextOutcome) {
    const domSources = contextSources.materializeDomTreeSources(treeOutcome, domContextOutcome);
    ctx.sources = domSources.sources;
    ctx.read_ok = domSources.read_ok;
    if (!ctx.read_ok) {
      // 桥声明的 DOM 失败 → 有界固定字符串；两个采集器都失败时 tree 优先。
      ctx.read_error = domSources.read_error;
    }
  }

  /**
   * 「这棵树读到了多少页面文字」写进 context.page_coverage。
   *
   * 分子 = 树里所有正文 label 的字符数；分母 = 主文档 innerText 长度 +
   * 每个跨进程帧里可见文字的字符数（帧那边在 frame_read_source 里已经算过）。
   *
   * 为什么必须分成"主文档 + 帧"两半：innerText 不跨 iframe，把两者混在一个
   * 数里，任何一侧读漏都会被另一侧的平均值盖住 —— 某教学平台那次就是这样，
   * 主文档读得很好（外壳 100%），正文一个字没有，而没有任何数字表达这件事。
   *
   * ER-008：不再用"读失败就静默缺席"的旧策略。只要存在 context 对象，就必须
   * 给出明确的 page_coverage —— 度量不了的（树不可用 / DOM 分母不可用 / 输入
   * 缺失或帧贡献未知）写 ratio:null、percent:null 加封闭的 unmeasurable 原因
   * 与固定字面量 hint。唯一 no-op：根本没有 context 对象（AX diff 包络）。
   * 优先级：树不可用 > DOM 上下文不可用 > 输入缺失。
   */
  _annotateCoverage(res, frames, opts) {
    if (!res || !res.context) return;
    try {
      const sources = res.context.sources || null;
      const treeStatus = sources && sources.tree ? sources.tree.status
        : (res.tree ? AX_SOURCE_STATUSES.COMPLETE : AX_SOURCE_STATUSES.FAILED);
      // 树不可用：来源失败，或返回的树为 null（包括"成功的空 AX 观察" ——
      // 来源 complete 但没有分子，同样量不了；它不是 failed 来源）。
      if (!res.tree || treeStatus !== AX_SOURCE_STATUSES.COMPLETE) {
        res.context.page_coverage = {
          ratio: null, percent: null,
          unmeasurable: 'tree_unavailable',
          hint: UNMEASURABLE_HINTS.tree_unavailable,
        };
        return;
      }
      // DOM 分母不可用：DOM 上下文来源 failed/timed_out（AX 读法上补全失败
      // 不丢树，但覆盖率没有分母）。有可用树时才轮到这条。
      const domStatus = sources && sources.dom_context
        ? sources.dom_context.status
        : (res.context.read_ok === false ? AX_SOURCE_STATUSES.FAILED : AX_SOURCE_STATUSES.COMPLETE);
      if (domStatus !== AX_SOURCE_STATUSES.COMPLETE) {
        res.context.page_coverage = {
          ratio: null, percent: null,
          unmeasurable: 'dom_context_unavailable',
          hint: UNMEASURABLE_HINTS.dom_context_unavailable,
        };
        return;
      }
      const stats = res.context.stats || {};
      const missing = [];
      for (const k of COVERAGE_INPUT_KEYS) {
        // P2-2：严格数值判定 —— Number(null)/Number('')/Number([]) 都是 0，
        // 不能把未观察到的输入当成"观察到零"。
        if (!isFiniteNumber(stats[k])) missing.push(k);
      }
      // 帧贡献：只认显式带来的聚合（opts.frameCoverage）。不从合并记录数组或
      // 公开 frame_hints 反推 —— frames=[] 本身不是"零帧"的证据。
      const fc = opts && opts.frameCoverage;
      if (!fc || fc.known !== true || !isFiniteNumber(fc.text_chars)) missing.push('frame_chars');
      if (missing.length) {
        res.context.page_coverage = {
          ratio: null, percent: null,
          unmeasurable: 'coverage_stats_missing',
          missing_fields: missing,
          hint: UNMEASURABLE_HINTS.coverage_stats_missing,
        };
        return;
      }
      const frameChars = fc.text_chars;
      const summed = docCoverage.sumLabelChars(res.tree);
      res.context.page_coverage = docCoverage.pageCoverage({
        treeChars: summed.chars,
        mainChars: Number(stats.text_chars),
        sameOriginChars: Number(stats.same_origin_chars),
        shadowChars: Number(stats.shadow_chars),
        frameChars,
        canvases: Number(stats.canvases),
        // AX 树算的是**可访问名**，天生比 innerText 多（aria-label / alt / title）。
        ax: !!(opts && opts.ax),
      });
    } catch (_) { /* 度量失败绝不影响读树 */ }
  }

  // 登录态 / 登录墙自查。长任务里每个关键步骤前都可以问一次，成本只是走一次
  // extractPageContext（不建树）。
  //
  // 为什么单独开一个原语而不是让调用方自己去 getTree().context 里翻：CSDN 那次
  // 事故里，登录态信息其实一直在 context 里，但它是个不显眼的小字段，且当时的
  // 判定还是错的（csrfToken 子串命中 "token" → 谎报已登录）。显式暴露成
  // "问一句就答一句"的原语，才能让"先验登录态"变成低成本的第一步。
  // 一次性 DOM 侧上下文（不建树）。authState 与 AX 读法共用：AX 自身的
  // context 只有 modals/session/stats，登录墙、校验错误、必填提示全都来自
  // 这条 DOM 扫描 —— 两条读法给出不一致的 context 只会让调用方怀疑读数。
  async _readContext(view) {
    // 归属 tab 由 view 反查（本方法只收 view）。回执要认领 pending，就必须知道
    // 这条请求属于哪个 tab —— 见 shared/ipc_guard.cjs。
    const tid = this._tabIdForContents(view && view.webContents);
    let res;
    try {
      res = await new Promise((resolve, reject) => {
        const id = ++this._requestId;
        this._pendingRequests.set(id, { resolve, reject, tabId: tid, kind: 'tree' });
        view.webContents.send('ai:context', { id });
        setTimeout(() => {
          if (this._pendingRequests.has(id)) {
            this._pendingRequests.delete(id);
            // ER-008：请求级超时带稳定理由码 deadline_exceeded。调用方（authState
            // / AX 补全）把它翻译成各自的不可用形状 —— 没有响应载荷，不撒谎说
            // "读到了空上下文"。
            const err = new Error('context read timeout');
            err.reason_code = 'deadline_exceeded';
            reject(err);
          }
        }, 5000);
      });
    } catch (e) {
      // 非截止的拒绝 = IPC 层失败 → 统一映射 ipc_error。异常原文不上公开载荷，
      // 只以理由码走封闭词表。
      if (!(e && e.reason_code)) e.reason_code = 'ipc_error';
      throw e;
    }
    // ER-008：剥内部 DTO，按采集结局给出状态。缺 DTO 的旧形状载荷按"有
    // context 即 complete"兼容推导。
    const obs = (res && res.__read_observation) || null;
    const dc = obs ? obs.dom_context : {
      status: (res && res.context) ? AX_SOURCE_STATUSES.COMPLETE : AX_SOURCE_STATUSES.FAILED,
      reason_code: (res && res.context) ? null : 'bridge_read_error',
    };
    const context = (res && res.context) || {};
    // legacy 兼容投影：context-only 读法的 read_ok 只看 DOM 上下文结局。
    context.read_ok = dc.status === AX_SOURCE_STATUSES.COMPLETE;
    if (!context.read_ok && dc.reason_code === 'bridge_read_error') {
      context.read_error = 'context-read-failed';
    }
    // ER-008-CORRECTION-01 P2-1：context-only 读法也材料化冻结的公开
    // context.sources —— PageManager 仍是唯一写入者；形状由 shared 构造器统一。
    context.sources = contextSources.materializeDomContextOnlySources(dc);
    return {
      context,
      status: dc.status || AX_SOURCE_STATUSES.NOT_REQUESTED,
      reason_code: (dc && dc.reason_code) || null,
    };
  }

  async authState(tabId) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { ok: false, error: 'no-such-tab', tab: tid };
    // ER-008：读失败 ≠ 未登录。三种失败类（桥声明 / IPC / 超时）都返回同一个
    // 精确失败对象 —— ok:false、logged_in:null、有界 read_status/reason_code、
    // 固定 error 文案；url/auth_wall/evidence/verdict 一律缺席。no-such-tab
    // 仍然是独立的 tab 解析错误，不属于读失败。
    let sup;
    try {
      sup = await this._readContext(view);
    } catch (e) {
      const code = (e && e.reason_code) || 'ipc_error';
      return {
        ok: false,
        tab: tid,
        logged_in: null,
        read_status: code === 'deadline_exceeded' ? 'timed_out' : 'failed',
        reason_code: code,
        error: 'Authentication state unavailable',
      };
    }
    if (sup.status !== AX_SOURCE_STATUSES.COMPLETE) {
      const code = sup.reason_code || 'bridge_read_error';
      return {
        ok: false,
        tab: tid,
        logged_in: null,
        read_status: code === 'deadline_exceeded' ? 'timed_out' : 'failed',
        reason_code: code,
        error: 'Authentication state unavailable',
      };
    }
    const ctx = sup.context || {};
    const wall = ctx.auth_wall || null;
    return {
      ok: true,
      tab: tid,
      url: ctx.url || null,
      auth_wall: wall,
      auth_surface: ctx.auth_surface || null,
      // 兼容旧形状：session.logged_in 仍从 context 取，但语义已收紧（见
      // shared/auth_wall.cjs）。确认的 auth_wall 是硬否决；credential surface
      // 单独暴露，不会因存在密码框就推翻 cookie/avatar 启发式。
      logged_in: ctx.session ? !!ctx.session.logged_in : null,
      evidence: (ctx.session && ctx.session.evidence) || [],
      // 一句话结论，方便直接读：调用方不必自己组合字段。
      verdict: wall && wall.detected
        ? 'AUTH_WALL — this tab is on a login page, not the site you meant to operate'
        : (ctx.auth_surface && ctx.auth_surface.present && ctx.auth_surface.kind === 'unknown'
          ? 'CREDENTIAL_SURFACE — password input is visible, but login context is not confirmed'
          : (ctx.session && ctx.session.logged_in
            ? 'looks-logged-in (heuristic)'
            : 'not-logged-in (heuristic) — verify before continuing')),
    };
  }

  // 视口截图（P0-1）。此前 ai-browser 只有元素树这一只"眼睛"：树里没有的
  // 东西（浮层、canvas、图片、CSS 遮挡、渲染错位）就完全不可见，而这类情况
  // 恰恰是操作失败的主因。调用方失败时第一反应是"看截图"，工具面必须支持。
  //
  // # 两档取帧，失败面正好互补（2026-11-02 裸 Electron 对照实测）
  //
  // 现场是 agent 在**后台**标签页（百度、dumate）上截图，各拿到一句
  // `captureScreenshot timeout after 20000ms — the page main thread is likely blocked`，
  // 而屏幕上是一张正常画面。这句话当时是**误诊**：对照实验把四种组合都测了一遍
  // （视图是否在屏幕上 × 主线程是否被脚本占死）：
  //
  //   屏幕上是这一页 + 空闲   ：capturePage 20ms ✓   CDP 61ms ✓
  //   被兄弟视图盖住  + 空闲   ：capturePage 9ms ✓    CDP >12s ✗   ← 主线程没忙，CDP 照样不返回
  //   屏幕上是这一页 + 占死   ：capturePage >20s ✗    CDP 要等主线程松手才答（e2e S1 实测）
  //   被兄弟视图盖住  + 占死  ：capturePage 18ms ✓   CDP >12s ✗
  //
  // CDP 的 Page.captureScreenshot 带 fromSurface:true 也只改变"像素从哪来"，**接单仍在
  // 渲染进程主线程**（探针曾记过"这一格 CDP 3.9s ✓"，e2e 复现不了 —— 那次并发里混了
  // 别的请求，数值作废，以 e2e/shot_ws.cjs 的 S1 为准）。所以它对两种情况都答不出来：
  // 被兄弟视图整个盖住（永远等不到帧，页面空不空闲都一样）、以及屏幕上那一页主线程被
  // 脚本占死（要等它松手）。而 capturePage() 拷的是那张视图自己的合成表面，被盖住时
  // 十几毫秒就回，而且是**活帧**（每 300ms 换底色的页面，隔 1.5s 再取颜色跟着变）。
  // 所以档位由"它是不是屏幕上那一张"决定，另一档兜底 —— 而不是像以前那样只有一条路，
  // 把所有失败都推给"页面主线程卡住"。
  //
  // 现场那句超时出在第①格：agent 截的是**后台**标签页（百度、dumate），那一格现在由
  // surface 档秒级应答。第②格（屏幕上 + 主线程占死）没有秒级答案，改善的是"不再谎称
  // 截不到"（旧的 20s deadline 比页面松手还慢，等于永远拿不到图）和"等待有上界"。
  //
  // # 分水岭的尺子换过一次（2026-11-03 探针实测，隐藏窗口那一格）
  //
  // 上面那四格都在**窗口可见**时测的，所以"它是不是屏幕上那一张"当时等价于"窗口可见
  // 且不是 activeTab"。窗口不显示时（agent 常在的状态）这条尺子量不出来：那时根本没有
  // 兄弟视图压在它上面，于是旧判据算成"没被盖住"→ CDP 优先。实测这一格错了：
  //
  //   窗口隐藏 + 正在重绘的页  ：capturePage 57–107ms ✓   CDP 1.1–2.1s ✓
  //   窗口隐藏 + 静态页        ：capturePage ✓            CDP 一直等到 20s deadline ✗
  //   窗口隐藏 + 从没激活过的视图：capturePage 2–3ms 空图   CDP 20s ✗（这一帧真的不存在）
  //
  // 也就是：窗口不在屏幕上时 CDP 只有在页面自己正在重绘时才答得出，而 surface 档几十毫秒
  // 就给帧 —— 旧顺序在最该快的那一格里选了慢的那一档。所以现在的判据是
  // "屏幕上现在是不是这一帧"（screenshotOpts.pickShotTiers）：**确定**是（窗口可见 +
  // 就是 activeTab）才让 CDP 优先，其余一律 surface 先、CDP 兜。
  //
  // 失败归因同样改了：两档的理由都进回执（旧实现后一档覆盖前一档，隐藏窗口那一发明明
  // 白等了 CDP 的 20s，回执却只说"这一页从来没画过"）。
  //
  // clip / fullPage / webp 只能由 CDP 应答（要视口外的布局、文档坐标或额外编码器），
  // 见 screenshot_opts.canUseSurface —— 那一发就真的会等，这是语义要求不是缺陷。
  async screenshot(tabId, opts = {}) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { ok: false, error: 'no-such-tab', tab: tid };

    const norm = screenshotOpts.normalizeScreenshotOpts(opts);
    if (!norm.ok) return { ok: false, error: norm.error, tab: tid };
    const o = norm.opts;

    // auto 的档位顺序由「屏幕上现在是不是这一帧」决定；显式 source 就是点名单一档
    // （不兜底：调用方要"只有 surface"或"只有 CDP"时，替他换档等于给一张他没要的图）。
    const tiers = screenshotOpts.pickShotTiers({
      source: o.source,
      windowOnScreen: this._windowOnScreen(),
      isActive: tid === this.activeTab,
    });

    // 每一档的失败原因都留着（见 screenshotOpts.joinShotFailures）。旧实现只有一个
    // lastError，后一档把前一档那句**覆盖**掉：隐藏窗口里那一发（surface 2ms 没帧 +
    // CDP 20s 超时）只回一句"这一页从来没画过"，而真正花掉 20 秒的那句
    // captureScreenshot timeout 不见了 —— 调用方既看不出钱花在哪，也分不清"根本没有帧"
    // 和"有帧但这一档取不到"。归因错会引着人去修错的东西。
    const failures = [];
    let frame = null;
    for (const tier of tiers) {
      if (tier === 'surface') {
        if (!screenshotOpts.canUseSurface(o)) {
          failures.push({ tier: 'surface', reason: 'cannot answer this request — fullPage/clip/webp need the render process' });
          continue;
        }
        frame = await this._shotFromSurface(view, o);
        if (frame) break;
        failures.push({ tier: 'surface', reason: 'no-surface-frame — this view has no readable surface (it has never painted, or the window is gone)' });
        continue;
      }
      const cdp = await this._shotFromCdp(tid, view, o);
      if (!cdp.error) { frame = cdp; break; }
      failures.push({ tier: 'cdp', reason: cdp.error });
    }
    if (!frame) return { ok: false, tab: tid, error: screenshotOpts.joinShotFailures(failures), tiers_tried: tiers };

    const imgData = frame.data;

    // 一次 evaluate 拿两样东西：可见密码框（截图不脱敏，泄密了得让调用方
    // 知道）和 devicePixelRatio —— 后者因为 CDP 的 clip 是 CSS 像素而输出
    // 是设备像素：调用方按 getBoundingClientRect 传 500 宽，Retina 上会
    // 拿到 1000 像素的图。没有这个比值，"zoom 拍元素"的调用方无法把图上的
    // 坐标换算回页面坐标。
    //
    // surface 档绝不为了这两个数去等主线程（图已经到手了）：1.5s 探不到就
    // 如实标 password_probe=skipped，dpr 改用"位图宽 / 视图宽"算出来。
    //
    // **CDP 档同样要限时**，而且理由更硬：这一档偏偏能在"屏幕上是这一页 + 主线程
    // 被占死"时给出帧（实测 3.9s），可紧随其后的这一次 evaluate 排的还是主线程的
    // 队（同一条命令实测 20s 不返回）。不限时的话，一张已经到手的好帧会因为
    // "顺便问问有没有密码框"而永久挂住 —— 那比原来的超时更糟。
    // 探测本来就是附属信息：探不到就如实说探不到，图照给。
    const probeBudgetMs = frame.source === 'surface' ? 1500 : 3000;
    let hasPwd = false;
    let dpr = null;
    let probeSkipped = false;
    try {
      const probe = this.evaluate(
        `(function(){var els=document.querySelectorAll('input[type=password]');` +
        `var pwd=false;for(var i=0;i<els.length;i++){var r=els[i].getBoundingClientRect();` +
        `if(r.width>0&&r.height>0)pwd=true;}return JSON.stringify({pwd:pwd,dpr:window.devicePixelRatio||1});})()`, tid);
      const p = await withDeadline(probe, probeBudgetMs, 'shot_probe');
      let parsed = null;
      try { parsed = typeof p === 'string' ? JSON.parse(p) : p; } catch (_) { /* evaluate 可能返回 undefined 或非 JSON */ }
      if (parsed && typeof parsed.pwd === 'boolean') {
        hasPwd = parsed.pwd;
        dpr = Number(parsed.dpr) || null;
      } else {
        // Promise fulfilled is not proof the probe ran: CDP can return undefined
        // when the renderer did not produce the expected value. Never turn that
        // into the stronger claim "there is no visible password input".
        probeSkipped = true;
      }
    } catch (_) {
      // 探测失败（含超时）不影响截图交付，但必须承认"密码框这件事没查成" ——
      // 不能把"没探到"当成"没有密码框"。
      probeSkipped = true;
    }
    if (dpr === null && typeof frame.meta.devicePixelRatio === 'number') dpr = frame.meta.devicePixelRatio;

    const summary = screenshotOpts.describeShot({
      format: o.format,
      mime: 'image/' + (o.format === 'jpeg' ? 'jpeg' : o.format),
      bytes: Buffer.byteLength(imgData, 'base64'),
      width: frame.meta.width,
      height: frame.meta.height,
      url: (this._getView(tid) && this._getView(tid).webContents.getURL()) || undefined,
      hasVisiblePasswordInput: hasPwd,
      passwordProbe: probeSkipped ? 'skipped' : undefined,
      devicePixelRatio: dpr,
      source: frame.source,
    });
    const mime = summary.mime;
    // path：直接把图写到磁盘。写失败要如实报错（不是"截图成功但没文件"）。
    let filePath = null;
    if (o.path) {
      try {
        fs.mkdirSync(path.dirname(o.path), { recursive: true });
        fs.writeFileSync(o.path, Buffer.from(imgData, 'base64'));
        filePath = o.path;
      } catch (e) {
        return { ok: false, tab: tid, error: 'screenshot captured but writing to ' + o.path + ' failed: ' + ((e && e.message) || e), ...summary };
      }
    }
    // 未知参数不再静默丢弃：调用方传了什么没被用上，回执里点名。
    //
    // `tab` 必须排除：它是**路由参数**（已经用来选中 tid 了），不是截图选项。
    // 此前调用方照文档传 `{tab, format}` 会收到 `ignored_params:['tab']`，
    // 看起来像"你传的 tab 被忽略了" —— 而它恰恰是唯一生效的那个。
    // 同理 `heal` / `node_id` 这类"调用层参数"也不该出现在这里。
    const known = { format: 1, quality: 1, fullPage: 1, clip: 1, path: 1, source: 1 };
    const ROUTING_ONLY = { tab: 1 };
    const ignored = Object.keys(opts || {})
      .filter((k) => !known[k] && !ROUTING_ONLY[k]);
    return {
      ok: true,
      tab: tid,
      // data 是 base64 裸数据（不带 data: 前缀）—— 调用方按需自己拼。
      data: imgData,
      mime,
      ...(filePath ? { path: filePath } : {}),
      ...(ignored.length ? { ignored_params: ignored } : {}),
      ...summary,
    };
  }

  /**
   * 缩略图：给标签组浮层（宫格）用的低分辨率快照，返回 data URL 或 null。
   *
   * 为什么不复用 screenshot()：那条路是"给 agent 的证明"—— 多档回落、密码框探测、
   * 5s 预算、元数据摘要。人只是想一眼看到每页长什么样，把那一整套跑一遍纯属浪费，
   * 而且 5s 的预算会让宫格里的图一张张慢慢冒出来。这一档只做一件事：拿视图的
   * 合成表面，缩到 460 宽，JPEG 交出去。
   *
   * 拿不到就是 null（从没画过的页确实没有帧），由浮层显示占位符 —— 绝不把空图
   * 当成"这页是白的"（同 _shotFromSurface 的判据）。
   */
  async thumb(tabId, opts = {}) {
    const view = this._getView(tabId);
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return null;
    const timeoutMs = Math.max(100, Math.min(3000, Number(opts.timeoutMs) || 1200));
    const width = Math.max(80, Math.min(1200, Number(opts.width) || 460));
    const quality = Math.max(30, Math.min(90, Number(opts.quality) || 62));
    // 取图的来源（可切：AI_BROWSER_THUMB_SOURCE=auto|cdp|capture）。
    //
    // 为什么默认走 CDP：capturePage 拷的是**合成表面**。宫格一打开，浮层就盖在
    // 那些页面上面；窗口在后台、或者页面从没被顶上来时，这块表面可能不存在
    // （空图）或停在上一帧（旧内容）—— 后者在界面上就是"缩略图乱"，
    // 而且只在某些平台上明显（2026-12-05 用户在 Windows 上反馈）。
    // CDP 的 Page.captureScreenshot 由渲染进程自己出一帧，与遮挡无关；
    // 实测 10 页一组每张 50–100ms，比"capturePage 空图重试 3 次"还快。
    // 拿不到（页面卡死/调试器挂不上）再退回 capturePage。
    const source = String(process.env.AI_BROWSER_THUMB_SOURCE || 'auto');
    let img = null;
    let from = 'cdp';
    if (source !== 'capture') {
      img = await this._thumbViaCdp(tabId, view, timeoutMs);
    }
    if (!img && source !== 'cdp') {
      from = 'capture';
      const flight = flightBegin('native:capturePage', { tab: tabId, why: 'thumb' });
      try {
        // 后台页（从来没被顶上来的）第一发是空图 —— 这一发本身会把它踢着画一帧，
        // 但那一帧不是立刻就有：实测隔 80ms 再发还是空，150ms 才稳定拿得到。
        // 3 次尝试 + 150ms 间隔是量出来的，不是拍的；再短就退化成"一半格子是空的"。
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt) await new Promise((r) => setTimeout(r, 150));
          try { img = await withDeadline(wc.capturePage(), timeoutMs, 'thumb'); }
          catch (_) { img = null; }
          if (img && typeof img.isEmpty === 'function' && img.isEmpty()) img = null;
          if (img) break;
        }
      } finally {
        flightEnd(flight);
      }
    }
    if (!img) return null;
    this._lastThumbSource = from;
    try {
      let out = img;
      const size = typeof img.getSize === 'function' ? img.getSize() : null;
      if (size && size.width > width) out = img.resize({ width });
      const buf = out.toJPEG(quality);
      return buf && buf.length ? 'data:image/jpeg;base64,' + buf.toString('base64') : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * 缩略图的 CDP 档：让渲染进程自己出一帧（不依赖合成表面）。
   *
   * 返回 **NativeImage**（不是 data URL）：缩放与编码统一交给 `thumb()` 做，
   * 这样两档（CDP / capturePage）出来的是同一种东西，不会出现"一档是图、
   * 一档是字符串"的分叉 —— 2026-12-05 我就把这里写错过一次，表现是
   * "CDP 明明抓到了，面板上一张都没有"。
   */
  async _thumbViaCdp(tabId, view, timeoutMs) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return null;
    try {
      this._ensureCdp(tabId, view, 'Page');
    } catch (e) {
      console.error('[thumb] cdp attach failed:', (e && e.message) || e);
      return null;
    }
    const dbg = wc.debugger;
    if (!dbg) return null;
    try {
      const shot = await withDeadline(
        dbg.sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 78, fromSurface: true }),
        Math.max(400, timeoutMs), 'thumbCdp'
      );
      if (!shot || typeof shot.data !== 'string') return null;
      const img = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
      if (!img || img.isEmpty()) return null;
      return img;
    } catch (_) {
      return null;
    }
  }

  // surface 档：capturePage() 把视图已经合成好的那一帧拷一份就走 —— 不发 CDP
  // 命令、不要求页面重新配合出一帧，所以"主线程被页面脚本占死"这一类页面照样截得到。
  //
  // 返回 null 只表示"这一档没东西"（视图从未画过、窗口被遮挡时 Electron 给空图、
  // 或超时），由调用方决定回落哪一档。绝不把 null 当成"页面是白的"——
  // 这条和 paintCheck 同一个判据（见 SPEC「取帧两条铁律」）。
  async _shotFromSurface(view, o) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return null;
    // 黑匣子：capturePage 是主进程里最"原生"的一条路（拿视图合成表面 → NSImage）。
    // 2026-11-28 那两次 objc_retain 段错误都在 JS 回调里，capturePage 与
    // addChildView 是两个头号嫌疑，谁都不标就永远只能猜。
    const flight = flightBegin('native:capturePage', {
      tab: (() => { try { return this._tabIdOfWebContents(wc); } catch { return null; } })(),
    });
    // 为什么要重试（2026-11-29，Electron 45 / WebContentsView）：
    //
    // 一个**从没被顶上来的**标签页，合成表面可能还不存在，第一次 capturePage 拿到
    // 的是空图（`no-surface-frame`）。而这一次调用本身会把它踢着画一帧 ——
    // 实测同一个视图：55ms 那发返回空，50ms 后再发就有图了。
    //
    // 所以这里不是"等它画"而是"踢一脚再拿"：每次尝试给 1.5s 上界（真挂住时不能
    // 一口气吃掉全部预算），空图就隔 120ms 再试，总时长仍受 _surfaceShotBudgetMs 约束。
    // 主线程被占死的页面不会因此变快 —— 那种情况本来就该落回 CDP 档。
    const budget = this._surfaceShotBudgetMs();
    const hardStop = Date.now() + budget;
    let img = null;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const left = hardStop - Date.now();
        if (left <= 0) break;
        const slice = Math.min(1500, left);
        try {
          img = await withDeadline(wc.capturePage(), slice, 'capturePage');
        } catch (_) {
          img = null;
        }
        if (img && typeof img.isEmpty === 'function' && !img.isEmpty()) break;
        img = null;
        if (Date.now() >= hardStop) break;
        await new Promise((r) => setTimeout(r, 120));
      }
    } finally {
      flightEnd(flight);
    }
    if (!img) return null;
    let buf = null;
    try {
      buf = o.format === 'jpeg'
        ? img.toJPEG(typeof o.quality === 'number' ? o.quality : 85)
        : img.toPNG();
    } catch (_) {
      return null;
    }
    if (!buf || !buf.length) return null;
    let px = { width: 0, height: 0 };
    try { px = img.getSize() || px; } catch (_) { /* 尺寸读不到就不报 dpr，图照给 */ }
    return {
      source: 'surface',
      data: buf.toString('base64'),
      meta: screenshotOpts.surfaceMeta(px, view.getBounds()),
    };
  }

  // CDP 档。整段是原来唯一那条路，搬进档位而已：截图命令 deadline 20s，
  // `clip.scale < 1` 按 scale=1 抓完本地缩。
  //
  // 顺序是这条档的要点：**先截图，后问元数据**。Page.getLayoutMetrics 和
  // Runtime.evaluate 一样是"要渲染进程主线程接单"的命令，而调用方要的是那张图；
  // 主线程慢（长任务、正在重排，未必占死）时，先问指标就是让截图多排一轮它用不上的队
  // —— 旧实现这里给的是 10s，实测把整发顶到 20s deadline 上（PM-29 钉住顺序）。
  // 指标问不到也不影响交付：尺寸/dpr 本来就有几何答案（视图边界 + 位图尺寸）。
  async _shotFromCdp(tid, view, o) {
    try {
      this._ensureCdp(tid, view, 'Page');
    } catch (e) {
      return { error: 'cdp-unavailable: ' + e.message };
    }
    const dbg = view.webContents && view.webContents.debugger;
    if (!dbg) return { error: 'cdp-unavailable' };
    let meta = {};
    try {
      const params = {
        format: o.format,
        fromSurface: true,
        captureBeyondViewport: o.fullPage,
      };
      if (o.quality !== undefined) params.quality = o.quality;
      // clip.scale < 1（"给我一张缩略概览"）**绝不交给合成器**：带 clip.scale 的
      // 截图会让 Chromium 按该比例临时重建 surface，窗口恰好在合成时就会贴上那张
      // 缩小的图 1–3 帧（见 SPEC「取帧两条铁律」，2026-10-25 实锤）。
      // 现在按 scale=1 抓、用 nativeImage 在我们自己这边缩 —— 输出尺寸一致，
      // 但不再碰合成器。scale>1（放大取值）仍交给 Chromium：本地放大得不到像素。
      let localScale = 1;
      if (o.clip && typeof o.clip.scale === 'number' && o.clip.scale > 0 && o.clip.scale < 1) {
        localScale = o.clip.scale;
        params.clip = { ...o.clip, scale: 1 };
      } else if (o.clip) {
        params.clip = o.clip;
      }
      const shot = await withDeadline(
        dbg.sendCommand('Page.captureScreenshot', params),
        20000, 'captureScreenshot'
      );
      if (!shot || typeof shot.data !== 'string') {
        return { error: 'empty screenshot result' };
      }
      // 需要缩小就自己做（见上：不把缩放交给合成器）。
      let imgData = shot.data;
      if (localScale !== 1) {
        try {
          const img0 = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
          if (!img0.isEmpty()) {
            const sz = img0.getSize();
            const w = Math.max(1, Math.round(sz.width * localScale));
            const resized = img0.resize({ width: w });
            imgData = o.format === 'jpeg'
              ? resized.toJPEG(typeof o.quality === 'number' ? o.quality : 80).toString('base64')
              : resized.toPNG().toString('base64');
          }
        } catch (_) { /* 缩失败就用原图（宁可图大，不要空图） */ }
      }
      // 回执里的尺寸/dpr：**截图拿到之后**再问，而且只给很短的预算。
      // Page.getLayoutMetrics 和 Runtime.evaluate 一样要排渲染进程主线程的队，
      // 旧实现把它放在截图前面、还给到 10s —— 页面主线程慢的时候，一张本可以早点
      // 交出去的图要先空等一整个指标预算（PM-29 钉住这个顺序）。
      // 问不到就用几何算：视图边界 = CSS 尺寸，位图宽 / 视图宽 = dpr。
      const geo = screenshotOpts.surfaceMeta(this._shotPixelSize(imgData), view.getBounds());
      try {
        const lm = await withDeadline(dbg.sendCommand('Page.getLayoutMetrics'), this._shotMetricsBudgetMs(), 'getLayoutMetrics');
        const vp = lm && lm.cssLayoutViewport ? lm.cssLayoutViewport : (lm && lm.layoutViewport) || null;
        if (vp && vp.clientWidth) {
          meta = { width: Math.round(vp.clientWidth), height: Math.round(vp.clientHeight || 0) };
          // 页面自己缩放过（Ctrl+/-）时 CSS 视口 ≠ 视图边界，dpr 仍按"位图/边界"算。
          if (typeof geo.devicePixelRatio === 'number') meta.devicePixelRatio = geo.devicePixelRatio;
        }
      } catch (_) { /* 布局指标拿不到就算了，截图本身才是主目标 */ }
      if (!meta.width) meta = geo;

      return { source: 'cdp', data: imgData, meta };
    } catch (e) {
      if (e && e.__deadline) {
        // 只陈述这一档自己的事实：**这条命令没被渲染进程接单**。至于"为什么"，要看
        // 另一档说了什么 —— 所以这句不再自带归因（旧文案对所有失败都断言"主线程被占着"，
        // 而现场其实是被兄弟视图盖住，误诊过一次）。两档的理由由 screenshot() 拼进同一句
        // 回执（screenshotOpts.joinShotFailures），调用方看到的是一个整体。
        return { error: e.message + ' — the render process never took this screenshot command' };
      }
      return { error: e.message };
    }
  }

  // surface 档的预算（毫秒）。正常情况下这一档是几十毫秒的事（拷一张已有的位图），
  // 给到 5s 是为了"视图刚被遮挡/正在销毁"这类会迟到的情况；超了就交给另一档。
  // env 可调是为了在 e2e 里造"这一档拿不到 → 落另一档"的对照组。
  _surfaceShotBudgetMs() {
    const v = Number(process.env.AI_BROWSER_SURFACE_SHOT_MS);
    return Number.isFinite(v) && v >= 100 ? v : 5000;
  }

  // 回执里的"布局指标"探测预算（毫秒）。它只是附属信息（CSS 视口尺寸），
  // 拿不到就用视图边界 + 位图尺寸算 —— 所以宁可短，不要让它把整发拖长。
  _shotMetricsBudgetMs() {
    const v = Number(process.env.AI_BROWSER_SHOT_METRICS_MS);
    return Number.isFinite(v) && v >= 100 ? v : 1500;
  }

  /** 位图（base64）的设备像素尺寸；解不开返回 0×0，调用方据此放弃 dpr 而不是报错。 */
  _shotPixelSize(b64) {
    try {
      const img = nativeImage.createFromBuffer(Buffer.from(String(b64), 'base64'));
      if (!img || img.isEmpty()) return { width: 0, height: 0 };
      return img.getSize() || { width: 0, height: 0 };
    } catch (_) {
      return { width: 0, height: 0 };
    }
  }

  /**
   * window.open 那一页，什么时候才收成我们的一页。
   *
   * 判据只有一个：**它自己有了第一份真实文档**。不是定时器、不是"扫一遍新建的
   * webContents 再按顺序认领" —— guest 是 createWindow 直接交到手上的，一次打开
   * 对应一个对象，并发也不会错配。
   *
   * 为什么非要等文档（实测，Electron 45.5.0）：在 about:blank 阶段把它挂进窗口，
   * preload 会**永久**失效（之后导航多少次都补不回来），表现就是 agent 读不了这
   * 一页的树；而老站点那句 `w = window.open(''); w.location = url` 恰恰是在空文档
   * 阶段赋值的 —— 一挂就废。反过来，等首个真实导航提交（did-navigate）再挂，
   * preload 保留、截图正常。
   *
   * 失败的导航也要收：那种情况下内核会走我们的错误页，不收就没有"页"可看。
   * 一直停在 about:blank 的（站点开了空窗、却从不导航）不建标签页 —— 没有文档
   * 就没有页，这是最诚实的表述，也避免了"挂上去换来一个永久没有桥的页面"。
   */
  _adoptPopupWhenDocumented(intent) {
    const guest = intent && intent.guest;
    if (!guest || guest.isDestroyed()) {
      recordError('popup_guest_dead', {
        url: String((intent && intent.plannedUrl) || '').slice(0, 200),
        how: 'createWindow',
      });
      return;
    }
    let done = false;
    const onNav = (_e, navUrl) => {
      const u = String(navUrl || '');
      if (!u || u === 'about:blank') return;   // 初始空文档：还不算"页"
      finish('commit');
    };
    const onFail = () => finish('fail');
    const onGone = () => { if (!done) { done = true; cleanup(); } };
    const cleanup = () => {
      try { guest.removeListener('did-navigate', onNav); } catch (_) { /* 已销毁 */ }
      try { guest.removeListener('did-fail-load', onFail); } catch (_) { /* 已销毁 */ }
      try { guest.removeListener('destroyed', onGone); } catch (_) { /* 已销毁 */ }
    };
    const finish = (why) => {
      if (done) return;
      done = true;
      cleanup();
      this._adoptPopupTab(intent, why);
    };
    guest.on('did-navigate', onNav);
    guest.on('did-fail-load', onFail);
    guest.on('destroyed', onGone);
    // window.open(url) 走得快时，回调这一刻可能已经提交了 —— 那就立刻收。
    const now = String(guest.getURL() || '');
    if (now && now !== 'about:blank') finish('already');
  }

  /** 把那个已经有文档的 guest 收成一页标签（唯一入口）。 */
  _adoptPopupTab(intent, why) {
    const guest = intent && intent.guest;
    if (!guest || guest.isDestroyed()) return;
    const url = String(guest.getURL() || intent.plannedUrl || '');
    let view = null;
    try {
      // Reapply the exact, Electron-merged preferences that created this guest.
      // WebContentsView adopts an existing WebContents by calling
      // WebContentsPreferences::SetFromDictionary(); that method clears the current
      // preference set before applying the dictionary. Reconstructing only a subset
      // (e.g. preload + sandbox) can silently reset other window.open preferences.
      // Keep the original options.webPreferences from setWindowOpenHandler/createWindow
      // so subsequent renderer processes use the same configuration as the first one.
      const webPreferences = intent.webPreferences;
      if (!webPreferences || typeof webPreferences !== 'object') {
        throw new Error('popup guest is missing its resolved webPreferences');
      }
      view = createView({
        webContents: guest,
        webPreferences,
      });
    } catch (e) {
      // 收不成一页（后台窗口正在销毁等）：关掉那个孤儿，别留一个看不见的页面。
      recordError('popup_adopt_failed', {
        url: url.slice(0, 200), why, error: String((e && e.message) || e),
      });
      try { guest.close(); } catch (_) { /* 已销毁 */ }
      return;
    }
    const openerVisible = intent.openerTabId === this.activeTab;
    let tabId = null;
    try {
      tabId = this.newTab(url, {
        view,
        // 导航已经由内核发起并提交：不许再 loadURL（那就是导航两遍）。
        externalNav: true,
        // 这一页已经有文档了，状态照它此刻的真实情况定，不再等一次可能已经过去的
        // did-finish-load。
        navDone: true,
        // 派生页跟打开它的那一页走：可见页里弹出来的照浏览器惯例弹到人眼前，
        // 后台页里弹出来的留在后台（agent 流程里登录/预览弹窗极多）。
        show: shouldShowChildTab({ openerIsVisible: openerVisible }),
        insertAfterTabId: intent.openerTabId,
        group: intent.group,
        ...(intent.popupRect ? { popupRect: intent.popupRect } : {}),
      });
    } catch (e) {
      recordError('popup_tab_failed', {
        url: url.slice(0, 200), why, error: String((e && e.message) || e),
      });
      try { guest.close(); } catch (_) { /* 已销毁 */ }
      return;
    }
    // 让 executeAction 的回执能报出"点这个开了那一页"（auto-follow 的判据）。
    this._openedTabs.set(intent.openerTabId, { id: tabId, at: Date.now(), url });
  }

  /**
   * 窗口此刻在不在屏幕上：可见、且没最小化。
   *
   * 三值 —— `null` 是"问不到"（没有窗口对象、或 isVisible 调用抛错）。取档位的
   * 那一档把 null 和 false 一样对待（见 screenshotOpts.pickShotTiers 里的理由：
   * surface 先答最坏也只是多花几毫秒，CDP 仍然是后手）。
   */
  _windowOnScreen() {
    if (!this.window) return null;
    let visible = null;
    try {
      if (typeof this.window.isVisible === 'function') visible = !!this.window.isVisible();
      if (typeof this.window.isMinimized === 'function' && this.window.isMinimized()) visible = false;
    } catch (_) { visible = null; }
    return visible;
  }

  /**
   * 这个标签页现在**不是**屏幕上的那一张（被同窗口另一张视图整个盖住）。
   *
   * 判据全部来自实测（见 screenshot() 上面那张表）：被盖住的视图 CDP 永远等不到帧，
   * capturePage 却能立刻给出它自己的活帧。
   *
   * 注意它**不是**取帧档位的那把尺 —— 档位问的是"屏幕上现在是不是这一帧"
   * （screenshotOpts.pickShotTiers）。窗口隐藏时这一条返回 false（那时没有"兄弟视图
   * 压在它上面"这回事），但那一格的档位同样不该先排 CDP：实测那种状态下只有正在重绘
   * 的页面答得出截图，静态页一直等到 20s deadline，而 surface 档 57–107ms 就给帧。
   * 问不到窗口可见性也按"没被盖住"办 —— 判据不确定时保持既有路径，不搞意外。
   */
  _isCoveredByOtherTab(tid) {
    if (tid === null || tid === undefined) return false;
    if (tid === this.activeTab) return false;
    return this._windowOnScreen() === true;
  }

  // AX probe read layer (P0). Additive — the default getTree path is untouched.
  // Reuses the per-tab shared debugger: enables the Accessibility + DOM domains
  // into the same reference-counted _cdpTabs entry as Network/Runtime, so teardown
  // and multi-client reference counting are unchanged.
  async getTreeViaAx(tabId, opts = {}) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { tree: null, context: null };
    const observationState = this._observationState(tid, view, true);
    if (observationState && observationState.watcherReady) await this._flushObservationWatcher(tid);
    try {
      this._ensureCdp(tid, view, 'Accessibility');
      this._ensureCdp(tid, view, 'DOM');
    } catch (e) {
      return { tree: null, context: null, error: 'cdp-unavailable' };
    }
    // 与 ui.act 同一类风险：这些全是 await CDP 命令（Accessibility.getFullAXTree /
    // DOM.getDocument / DOM.resolveNode），渲染进程主线程被占住时它们不返回。
    // getTree 的 preload 路径有 5s 超时，这条 AX 路径此前没有 —— 补上。
    try {
      const main = await withDeadline(
        axExtractor.extractFromDebugger(view.webContents.debugger),
        15000, 'get_tree(ax)'
      );
      // #1: decorate link/button nodes with their absolute target URL (read-only).
      // Generic — agent sees "where clicking takes me" instead of guessing labels.
      if (main && main.tree && view.webContents.debugger) {
        main.tree = await withDeadline(
          axExtractor.attachHrefs(view.webContents.debugger, main.tree),
          15000, 'get_tree(ax).attachHrefs'
        );
      }
      const out = await this._finishAxTree(main, view, tid, opts);
      // AX 树的 context 只有 modals/session/stats —— 登录墙、校验错误、必填提示
      // 都在 DOM 扫描里。此前 ax:true 的调用方拿到的是一份"更薄"的上下文：
      // 同一个页面，默认读法说"这是登录页"，ax 读法什么都不说。这里把 DOM 侧
      // 缺的字段补齐（不覆盖 AX 已有的），两条读法的 context 才可比。
      //
      // ER-008：补全是 fill-only（八个键、九个数值统计），DOM 侧只在
      // status=complete 时参与；非空 AX 值（含 []）永远赢，null DOM 值不拷。
      // merged_fields / merged_stats_fields 精确记录**实际拷贝**了什么；
      // fields/stats_fields 仍描述 DOM 来源的完整观察集。补全失败/超时只影响
      // dom_context 来源状态 —— 到手的 AX 树原样保留。
      if (out && out.context) {
        let sup;
        try {
          sup = await this._readContext(view);
        } catch (e) {
          sup = {
            context: {},
            status: (e && e.reason_code) === 'deadline_exceeded' ? AX_SOURCE_STATUSES.TIMED_OUT : AX_SOURCE_STATUSES.FAILED,
            reason_code: (e && e.reason_code) || 'ipc_error',
          };
        }
        const domCtx = sup.context || {};
        const mergedFields = [];
        const mergedStatsFields = [];
        if (sup.status === AX_SOURCE_STATUSES.COMPLETE) {
          for (const k of MERGE_FILL_KEYS) {
            if (out.context[k] == null && domCtx[k] != null) {
              out.context[k] = domCtx[k];
              mergedFields.push(k);
            }
          }
          // session 优先级：非空 AX session 保留；AX 缺失/空对象且 DOM complete
          // 时才拷 DOM session；DOM 侧不可用就保留 AX 空 session，绝不伪造
          // logged_in:false。
          if ((!out.context.session || !Object.keys(out.context.session).length)
            && domCtx.session && Object.keys(domCtx.session).length) {
            out.context.session = domCtx.session;
          }
          if (!out.context.stats || typeof out.context.stats !== 'object') out.context.stats = { layer: 'ax' };
          for (const k of DOM_STATS_FIELDS) {
            const v = domCtx.stats ? domCtx.stats[k] : undefined;
            // P2-2：严格数值判定后才拷入并记 provenance。null/''/[]/NaN 不拷、
            // 不进 merged_stats_fields；真实数字 0（含 undefined 之外的一切
            // 有限数字）照常拷。
            if (out.context.stats[k] == null && isFiniteNumber(v)) {
              out.context.stats[k] = v;
              mergedStatsFields.push(k);
            }
          }
        }
        // PageManager 独家材料化 context.sources。AX 读法不带 legacy read_ok /
        // read_error（那是 DOM 桥的传输字段）；sources 才是权威。
        out.context.sources = contextSources.materializeAxSources(sup, mergedFields, mergedStatsFields);
      }
      // 分母（text_chars）补完了，这时候才算覆盖率。frames 与帧贡献聚合由
      // _finishAxTree 的临时交接带过来 —— 剥掉内部标记再返回。
      if (out) {
        const framesForCoverage = out.__frames || [];
        const frameCoverage = out.__frame_coverage || { known: false, text_chars: null };
        delete out.__frames;
        delete out.__frame_coverage;
        this._annotateCoverage(out, framesForCoverage, { ax: true, frameCoverage });
      }
      this._attachObservation(out, tid, view, { projection: 'ax:full' });
      return out;
    } catch (e) {
      if (e && e.__deadline) {
        return { tree: null, context: null, error: e.message + ' — the page main thread is likely blocked' };
      }
      throw e;
    }
  }

  async _finishAxTree(main, view, tid, opts) {
    // P0 down-drill: splice OOPIF sub-frame editors into the main AX tree so
    // editors rendered in cross-process iframes (B站 write-article: york/read-draft)
    // become visible to `ui.get_tree {ax:true}`. Each sub-frame is read by
    // executeJavaScript in its own context (top-frame AX + querySelector can't
    // reach OOPIF content), then merged purely by mergeFrameTrees.
    //
    // ER-007 / P3：主 AX 树在进入这里之前已经到手 —— 从这里起，帧富集（树合并 /
    // 上下文合并 / hints）全是**可选增强**。任何一步失败只降级自己那一步：
    // 丢了主树去报 read 失败，比少一份帧富集糟糕得多。
    let result = null;
    let stageFailure = null;
    // ER-008：帧贡献聚合。致命异常（没有 typed result）或未登记的注入 mock
    // → 未知；绝不从 frames=[] 或合并记录反推。
    let frameCoverage = { known: false, text_chars: null };
    try {
      result = await this._readOopifFrames(view, tid);
    } catch (_) {
      // 只保留"哪一步失败了"这个有界事实；异常原文不进公开载荷。
      stageFailure = 'frame-read-failed';
    }
    // ==== P3 canonical normalization —— 唯一一次调用点 ====
    // 合并（树/上下文）、hints、coverage 全部只认这一份归一化结果。从这里
    // 往后**不再读**原始 result.frames：一条被 aggregateFrameStage 判为
    // invalid 的记录，绝不能还留在真正返回的树里。
    let stageResult = null;
    let frames = [];
    if (result) {
      const normalized = frameProbe.normalizeFrameStageRecords(result);
      stageResult = normalized.result;
      frames = normalized.frames;
      // 生产者 sidecar 只有 record/ledger 自洽时才可信：一旦有枚举范围内的
      // 记录被拒绝，帧贡献就是未知 —— 绝不用被拒记录的文字量给缩水的树凑分母。
      frameCoverage = normalized.coherent
        ? (this._frameCoverageByResult.get(result) || { known: false, text_chars: null })
        : { known: false, text_chars: null };
    }
    let treeMergeFailed = false;
    let contextMergeFailed = false;
    if (frames.length && main && main.tree) {
      // mergeFrameTrees 是纯操作：先算候选，**成功才赋值**。失败时 main.tree
      // 保持合并前的确切状态（同一个对象、同样内容），不做任何"尽力而为"的拼接。
      let candidate = null;
      try {
        candidate = mergeFrameTrees(main.tree, frames);
      } catch (_) {
        treeMergeFailed = true;
      }
      if (!treeMergeFailed) {
        main.tree = candidate;
        // 上下文合并独立成界：它失败**不能**回滚已经成功的树合并。
        if (main.context) {
          try {
            const mergedCtx = frameProbe.mergeFrameContext(main.context, frames);
            if (mergedCtx) Object.assign(main.context, mergedCtx);
          } catch (_) {
            contextMergeFailed = true;
          }
        }
      }
    }
    if (treeMergeFailed) {
      // 树没合进去，这些帧记录也不能进 coverage 分母 —— 否则分母照加、分子
      // 不动，覆盖率被伪装成"读到了"。整批丢弃，帧贡献标未知。
      frames = [];
      frameCoverage = { known: false, text_chars: null };
    }
    // ER-007：主树到手 + 帧阶段已调起 ⇒ frame_hints 必然出现 —— 即使一条
    // 合并记录都没有（no_frames / 全空 / 全失败 / 超时 / 枚举失败，零记录
    // 保留 legacy auto_ax='no-new-content'）。主 AX 在帧阶段**之前**失败时
    // 不产生 hints，那份主读失败契约不变。
    // 每一条降级都是**固定字面量**：不拼异常消息、不透任意抛出对象。
    if (main && main.context) {
      let hints = null;
      if (stageFailure) {
        hints = { auto_ax: 'failed', reason: stageFailure, frame_stage: 'failed' };
      } else if (treeMergeFailed) {
        hints = { auto_ax: 'failed', reason: 'frame-tree-merge-failed', tree_merge: 'failed' };
      } else {
        try {
          hints = this._frameHints(stageResult, frames);
        } catch (_) {
          hints = null;
        }
        if (!hints || typeof hints !== 'object') {
          // 兜底纯字面量：它自身没有可失败的地方，hints 失败不会二次逃逸。
          hints = { auto_ax: 'failed', reason: 'frame-hints-assembly-failed', frame_stage: 'failed' };
        }
        if (contextMergeFailed) hints = { ...hints, frame_context_merge: 'failed' };
      }
      main.context.frame_hints = hints;
    }
    // 覆盖率在两条读法上是同一个口径（同一个函数），否则"ax:true 覆盖率 60%、
    // 默认读法 40%"只会让调用方怀疑读数本身。
    // 这里只把 frames 和帧贡献聚合挂给调用方，**不能在这里算**：AX 的
    // context.stats 还要等 getTreeViaAx 补完 DOM 侧字段（含 text_chars）才有
    // 分母。__frames / __frame_coverage 都是临时内部交接，getTreeViaAx 在
    // 返回前剥掉 —— 公开回执里一个都不出现。
    if (main) {
      main.__frames = frames || [];
      main.__frame_coverage = frameCoverage;
    }
    // #4: incremental diff — return only newly appeared / hidden interactive
    // nodes since the last ax read on this tab (feeds: small payload per scroll).
    if (opts.mode === 'diff') {
      const lite = this._liteFromTree(main.tree);
      const prev = this._axDiffCache.get(tid) || null;
      if (prev && prev.size) {
        this._axDiffCache.set(tid, lite);
        return { tree: null, context: null, diff: diffLite(prev, lite) };
      }
      this._axDiffCache.set(tid, lite);
    }
    // #4: interactive subset — prune layout-only branches to cut token cost.
    if (opts.subset === 'interactive' && main.tree) {
      main.tree = axExtractor.filterInteractive(main.tree);
    }
    // 同 getTree：把 value_fetch_ref 展开成带实际 tab 的 value_fetch。
    if (main && main.tree) expandValueFetchTree(main.tree, tid);
    return main;
  }

  // Lite interactive snapshot derived from an already-built tree (no second CDP
  // read). Keyed by backendDOMNodeId for cheap diff across reads.
  _liteFromTree(tree) {
    const out = new Map();
    (function w(t) {
      if (!t) return;
      if (t.backendDOMNodeId != null && ((t.actions || []).length > 0 || t.editor_type)) {
        out.set(t.backendDOMNodeId, { id: t.id, role: t.role, label: t.label || '' });
      }
      for (const c of t.children || []) w(c);
    })(tree);
    return out;
  }

  // 子帧侧的上下文探测（在子帧自己的 JS 上下文里执行）。只做两件读操作：
  // 收集"请输入/必填"类占位符，以及 aria-invalid 字段对应的错误文案。
  // 规则与顶层 extractor 的 scanRequiredHints / validation_errors 同源 ——
  // 两边给出不同口径的提示，等于让调用方自己判断信谁。
  _frameCtxJs() {
    return `(function(){
      var hints=[], ves=[];
      try{
        var els=document.querySelectorAll('input[placeholder],textarea[placeholder],[contenteditable][data-placeholder]');
        for(var i=0;i<els.length&&hints.length<10;i++){
          var p=els[i].getAttribute('placeholder')||els[i].getAttribute('data-placeholder');
          if(p&&/请\\s*(输入|填写|选择)|必填|必选|不能为空/.test(p)&&hints.indexOf(p)<0)hints.push(p.slice(0,50));
        }
      }catch(e){}
      try{
        var inv=document.querySelectorAll('[aria-invalid="true"]');
        for(var j=0;j<inv.length&&ves.length<10;j++){
          var el=inv[j],t='';
          var ids=(el.getAttribute('aria-describedby')||'').split(/\\s+/);
          for(var k=0;k<ids.length;k++){var d=ids[k]&&document.getElementById(ids[k]);if(d){t=(d.textContent||'').trim();if(t)break;}}
          if(!t){var par=el.parentElement;if(par){var e=par.querySelector('[class*=error],[class*=err],[role=alert]');if(e)t=(e.textContent||'').trim();}}
          ves.push({text:t.slice(0,120),near:el.id||el.name||el.getAttribute('aria-label')||el.getAttribute('placeholder')||''});
        }
      }catch(e){}
      return JSON.stringify({required_hints:hints,validation_errors:ves});
    })()`;
  }

  // Read the **content** of each out-of-process sub-frame via
  // Frame.executeJavaScript (runs in that frame's own context).
  //
  // ER-007 冻结的私有返回契约：
  //   { frames: [...legacy 成功合并记录...],           — 继续 feed mergeFrameTrees /
  //                                                      mergeFrameContext / summarizeFrameRead / _annotateCoverage
  //     ledger: [...每个被枚举的帧恰好一条终态...],     — 只 feed aggregateFrameStage
  //     enumeration_status: 'enumerated'|'no_frames'|'enumeration_failed',
  //     frames_enumerated: number|null }               — null 仅枚举失败
  //
  // 每帧 primary 结局互斥：read | empty | failed | timed_out | invalid_result
  // | not_attempted。理由码封闭：execution_failed / collector_error(+sub_reason)
  // / deadline_exceeded / null_result / malformed_result / budget_exhausted。
  //
  // # 预算（唯一持有者）
  //
  // 整个帧阶段共享一个 15,000ms 顺序预算，没有 per-frame 上限（冻结的取舍：
  // 第一个挂死的帧可能吃光 15s，后续帧如实报 not_attempted，不冒充 empty）。
  //   - 先枚举并把所有非主帧的序号占满，**再**起表（deadlineAt 在第一次
  //     primary 尝试之前取，不是 getTree 入口）；
  //   - 每个 content / context 调用各自 withDeadline(剩余预算) —— 绝不把整个
  //     循环包在一层外超时里（那会丢掉已完成的帧结果），也绝不 withDeadline(0)
  //     （deadline.js 把 falsy 0 顶成默认 15s，所以 remaining<=0 时先查再调）；
  //   - 超时**不取消**渲染进程里的 executeJavaScript：迟到的结果不再被 await、
  //     永不合并，但也不谎称"已取消"。
  //
  // # 序号与 ledger
  //
  // frameSeq 在任何尝试之前预留：某个帧读不到时序号不回填，否则树里的
  // `frame-N` 会指向另一个帧（agents 会照着 ref 去操作，指错比没有更坏）。
  // ledger 恰好在序号预留处建 —— 每个被枚举的帧一条、恰好一个终态；缺省即
  // not_attempted/budget_exhausted，被预算饿死的帧不必逐个补写。
  //
  // 采集规则在 shared/frame_read_source.js；DTO 分类用 classifyFrameDto
  // （映射精确：裸 null -> null_result，形状坏 -> malformed_result，tagged
  // empty -> empty，collector_error -> failed + sub_reason）。
  async _readOopifFrames(view, tabId) {
    // —— 枚举：先占满所有序号。getter/迭代抛错 -> enumeration_failed，不伪造
    // per-frame 结局（ledger 空、计数全零、frames_enumerated=null）。
    let subs = null;
    try {
      // ER-013 测试故障：只让**枚举**这一步失败，并走真实的 catch → typed
      // result 通路（enumeration_status='enumeration_failed'、frames_enumerated
      // =null、frames_read=0、ledger 空、按未知登记帧覆盖）。绝不绕过
      // getTreeViaAx / _finishAxTree / aggregateFrameStage —— E2E 必须测到
      // 真正的公开路径。三重 env 门没全开时这一行完全不执行。
      if (testFaults.isTestFaultEnabled('AI_BROWSER_TEST_FAIL_AX_FRAME_ENUMERATION')) {
        throw new Error(testFaults.TEST_FAULT_MESSAGES.AI_BROWSER_TEST_FAIL_AX_FRAME_ENUMERATION);
      }
      const root = view.webContents.mainFrame;
      if (root && root.framesInSubtree) {
        subs = [];
        for (const frame of root.framesInSubtree) {
          if (frame === root) continue; // main frame handled by AX path
          subs.push(frame);
        }
      }
    } catch (_) { subs = null; }
    if (!subs) {
      const result = { frames: [], ledger: [], enumeration_status: 'enumeration_failed', frames_enumerated: null };
      // ER-008：枚举失败 → 帧贡献未知。typed result 也要登记 sidecar。
      this._frameCoverageByResult.set(result, { known: false, text_chars: null });
      return result;
    }
    const enumeration_status = subs.length ? 'enumerated' : 'no_frames';

    // ledger 在序号预留处建：缺省 not_attempted/budget_exhausted。
    const ledger = subs.map((_frame, i) => ({
      ref: 'frame-' + (i + 1),
      status: 'not_attempted',
      reason_code: 'budget_exhausted',
      elapsed_ms: 0,
      timeout_ms: 0,
    }));

    // —— 预算起表：所有序号预留完之后、第一次 primary 尝试之前（冻结设计
    // 的顺序）。ledger/枚举簿记不消耗帧阶段预算。
    const deadlineAt = Date.now() + FRAME_STAGE_BUDGET_MS;

    const out = [];

    // ER-008：帧贡献聚合（page_coverage 的帧分母）。只在 primary 结局上累计：
    //   no_frames → 已知零；enumerated → 所有帧 read/empty 且每个 read 都有
    //   校验过的数值 text_chars 才已知；read 计入其数值（哪怕 text_only 低于
    //   20 字门槛、不出合并记录 —— 累计点在 gate 之前）；empty 计零；任何
    //   failed/timed_out/invalid_result/not_attempted → 未知。primary 之后的
    //   context 富集失败/跳过不影响已到手的 primary 文字数。
    let coverageKnown = true;
    let coverageChars = 0;

    for (let i = 0; i < subs.length; i++) {
      const frame = subs[i];
      const seq = i + 1;
      const key = 'frame-' + seq;
      const prefix = 'axf-' + seq + '-';
      const entry = ledger[i];

      let remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        // 这一帧及其后所有帧的 primary 都没开始 —— entry 缺省即 not_attempted。
        break;
      }

      // —— primary 内容读取（per-call deadline；同步 throw 也算 failed）——
      const t0 = Date.now();
      let dto = null;
      try {
        dto = await withDeadline(
          frame.executeJavaScript(buildFrameReadSource(prefix)),
          remaining,
          'oopif-frame-content(' + key + ')'
        );
      } catch (e) {
        entry.elapsed_ms = Date.now() - t0;
        entry.timeout_ms = remaining;
        if (e && e.__deadline) {
          entry.status = 'timed_out';
          entry.reason_code = 'deadline_exceeded';
          // 这一帧把剩余预算吃光：之后的帧全部保持 not_attempted 缺省。
          coverageKnown = false;
          break;
        }
        entry.status = 'failed';
        entry.reason_code = 'execution_failed';
        coverageKnown = false;
        continue; // 快速失败不烧预算 —— 预算还有就继续下一帧
      }
      entry.elapsed_ms = Date.now() - t0;
      entry.timeout_ms = remaining;

      const cls = classifyFrameDto(dto);
      if (cls.status === 'invalid_result') {
        entry.status = 'invalid_result';
        entry.reason_code = cls.reason_code; // null_result | malformed_result
        coverageKnown = false;
        continue;
      }
      if (cls.status === 'failed') {
        entry.status = 'failed';
        entry.reason_code = 'collector_error';
        entry.sub_reason = cls.sub_reason; // no_document_body | selector_error
        coverageKnown = false;
        continue;
      }
      if (cls.status === 'empty') {
        entry.status = 'empty';
        // 缺省的 budget_exhausted 只属于 not_attempted；终态一旦落地就换上
        // 它自己的理由（empty/read 本身不带任何 reason/sub_reason）。
        delete entry.reason_code;
        delete entry.sub_reason;
        continue; // 聚合：tagged empty 计零，不改变 known
      }

      // —— primary read。成功的读永远不被下面的 gate/context 步骤降级。
      entry.status = 'read';
      delete entry.reason_code;
      delete entry.sub_reason;
      entry.representation = cls.representation; // 'nodes' | 'text_only'
      const nodes = Array.isArray(dto.nodes) ? dto.nodes : [];
      const chars = (dto.stats && Number(dto.stats.text_chars)) || 0;
      // 聚合：read 计入**校验过的**数值 text_chars。缺统计 = 未观察到 → 未知，
      // 绝不按 0 处理（那会把"没量到"伪装成"量到了零"）。
      const readChars = dto && dto.stats ? Number(dto.stats.text_chars) : NaN;
      if (Number.isFinite(readChars)) coverageChars += readChars;
      else coverageKnown = false;
      // text_only 1–19 字：读成功、低于 20 字门槛 —— 不出 gate、不做 context
      // （保持现有 skip-before-context 位置），它消耗了一次 primary 尝试、
      // 计入 frames_collected，但 frames_unrepresented 也会如实 +1。
      if (cls.representation === 'text_only' && chars < 20) {
        entry.gate_emitted = false;
        entry.context_status = 'skipped';
        entry.context_reason_code = 'gate_threshold';
        continue;
      }
      entry.gate_emitted = true;

      // —— gate/tree 记录（nodes 正常门节点；text_only ≥20 字合成门节点，
      // 带**绝对** src —— 树里出现的东西调用方就应该能直接用）。
      const tree = {
        id: key,
        role: 'generic',
        label: frame.name || ('frame-' + seq),
        states: [],
        actions: [],
        ...(dto.url ? { src: dto.url } : {}),
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        children: nodes.map((n) => ({
          id: n.id,
          role: n.role,
          label: n.label || '',
          ...(n.url ? { url: n.url } : {}),
          states: n.states || (n.editor_type ? ['editable=' + n.editor_type, 'focusable'] : ['focusable']),
          ...(n.editor_type ? { editor_type: n.editor_type } : {}), // first-class, mirrors main AX path
          // 只读内容块没有动作。此前一律给 ['click','focus','type','setContent','clear']，
          // 于是每个段落都被报成"可以往里打字" —— agent 照着做，然后拿到一串
          // 莫名其妙的失败。
          actions: (n.states || []).indexOf('readonly') >= 0
            ? []
            : (n.role === 'button'
              ? ['click', 'focus']
              : ['click', 'focus', 'type', 'setContent', 'clear']),
          bounds: n.bounds,
        })),
      };
      const record = {
        key,
        label: frame.name || ('frame-' + seq),
        // frame.url 是 WebFrameMain 的绝对地址；dto.url 是页内 location.href。
        // 两个都试，拿到的第一个能用的就写进 hints（走新标签打开时要用绝对地址）。
        src: dto.url || frame.url || null,
        tree,
        context: null,
        stats: dto.stats || null,
      };

      // —— 可选 context 富集（只属于 primary read；失败/超时绝不降级主读）。
      remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        // primary 已入账，context 没预算了 —— 明确记 skipped，不静默；
        // 之后的帧全部 not_attempted。
        entry.context_status = 'skipped';
        entry.context_reason_code = 'budget_exhausted';
        out.push(record);
        break;
      }
      try {
        const rawCtx = await withDeadline(
          frame.executeJavaScript(this._frameCtxJs()),
          remaining,
          'oopif-frame-context(' + key + ')'
        );
        record.context = typeof rawCtx === 'string' ? JSON.parse(rawCtx) : rawCtx;
        entry.context_status = 'read';
      } catch (e) {
        if (e && e.__deadline) {
          // context 超时 = 剩余预算被等光：主读与已完成的记录都保住，
          // 之后的帧全部 not_attempted。
          entry.context_status = 'failed';
          entry.context_reason_code = 'deadline_exceeded';
          out.push(record);
          break;
        }
        // 快速 context 失败不烧预算：树照常返回，循环继续。
        entry.context_status = 'failed';
        entry.context_reason_code = 'execution_failed';
      }
      out.push(record);
    }

    // ER-008：冻结返回对象（frames/ledger/enumeration_status/frames_enumerated
    // 四键不变）在创建后立刻按对象身份登记帧贡献聚合 —— 不加第五个键，不进
    // ledger，不进 frame_hints。任何 not_attempted 残留（预算饿死/超时截断）
    // 都说明帧阶段没跑完整 → 未知。
    const frameCoverage = (!coverageKnown || ledger.some((e) => e.status === 'not_attempted'))
      ? { known: false, text_chars: null }
      : { known: true, text_chars: coverageChars };
    const result = { frames: out, ledger, enumeration_status, frames_enumerated: subs.length };
    this._frameCoverageByResult.set(result, frameCoverage);
    return result;
  }

  // C (plan §9.5): materialize data-ai-id for interactive elements at the act/peek
  // boundary only. Reading (getTreeViaAx/axRead) never touches the DOM. Idempotent:
  // existing handles (default extractor's `e:...`) are preserved, never overwritten.
  async _ensureAxHandles(view, tabId) {
    if (!view || !view.webContents || !view.webContents.debugger) return;
    try {
      this._ensureCdp(tabId, view, 'Accessibility');
      this._ensureCdp(tabId, view, 'DOM');
      await axExtractor.ensureHandles(view.webContents.debugger);
    } catch (e) { /* no CDP: fall through to the preload path */ }
  }

  // A (plan §9.5): `ui.peek` — safely explore the "next step". Hover-reveal is
  // non-committing (mouseMoved without press), so it never double-clicks or
  // mis-triggers; we return the AX diff (newly revealed / hidden interactive
  // nodes) so the agent can discover folded entries (e.g. B站 写文章) without
  // guessing URLs. Revert moves the pointer away to close the submenu.
  async peek(tabId, target, opts = {}) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { revealed: [], hidden: [], mode: 'hover', error: 'Tab not found' };
    if (!target) return { revealed: [], hidden: [], mode: 'hover', error: 'No target' };
    const out = { revealed: [], hidden: [], mode: 'hover' };
    try {
      this._ensureCdp(tid, view, 'Page'); // 只为挂上 debugger（Input 域没有 enable）
    } catch (e) { return { ...out, error: 'cdp-unavailable' }; }
    const dbg = view.webContents.debugger;
    try {
      const center = await this.evaluate(
        `(function(){var el=${findRefExpr(JSON.stringify(target))};if(!el)return null;` +
        `el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});` +
        `var r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`,
        tid);
      // 定位不到 target 必须如实报错。此前直接返回未带 error 的空 out，与"hover 了
      // 但这里确实没有可展开项"完全无法区分 —— agent 会误判成"菜单没有更深的入口"
      // 而放弃探索，实际只是 target 拼错/句柄失效。
      if (!center) {
        return { ...out, error: 'target_not_found: no element with data-ai-id=' + String(target) };
      }
      const send = (method, params) => dbg.sendCommand(method, params);
      // 区分"没传"与"显式传 0"：0 是合法语义（hoverMs=0 不等、revertMs=0 不回撤）。
      // 原来的 `Number(x) || 450` 把 0 当 falsy 顶成默认值，revertMs=0 永远失效。
      const msOr = (v, dflt) => (v === undefined || v === null || v === '') ? dflt : Math.max(0, Number(v) || 0);
      try {
    // 抢焦点会打断人正在做的事（agent 干活时人几乎不能用电脑）。
    // 策略见 _focusWindow：默认只保证窗口可见，不把它拽到最前、不抢焦点。
    this._focusWindow(view);
      } catch (e) {}
      //
      // 顺序是「先悬停拍一张，再挪开拍一张」，不是反过来。
      //
      // 反过来（先挪开落基线、再悬停）要求基线是"干净的"，也就是鼠标必须真的已经
      // 离开目标、且菜单已经收完。这条做不到：菜单是带动画收起的，等多久取决于
      // 站点 —— 实测 B站 头部「收藏」的下拉，鼠标挪开后 3 轮分别要 522 / 496 /
      // 491ms 才从 DOM 里消失。写死等待时长不是 150ms 只有 2/4 命中，就是 550ms
      // 也照样会漏（都试过）。
      //
      // 更麻烦的是"判断鼠标是否还在目标上"这一步本身也不可靠（el.matches(':hover')
      // 在连续调用时给出的结果会跳），于是连"要不要等"都判断错。
      //
      // 换成先悬停再挪开，两张快照都是自己亲手造成的，与调用前的鼠标位置无关：
      //   A = 悬停着（菜单在）  B = 挪开后（菜单不在）
      //   revealed = A \ B  → "悬停带来的东西"，无论鼠标一开始在哪。
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x, y: center.y });
      const hoverMs = msOr(opts.hoverMs, 450);
      await new Promise((r) => setTimeout(r, hoverMs));
      const snapWith = await this.getTree(false, tid);
      // 取不到快照就必须报错，不能拿空数组当基线 —— 那样另一张里的每一个节点都会
      // 变成"新出现的"，一屏假结果比报错危险得多。
      if (!snapWith || !snapWith.tree) {
        return { ...out, error: 'snapshot_failed: 拿不到悬停时的语义树' };
      }
      const nodesWith = treeDiff.flattenTree(snapWith.tree);
      // 挪开鼠标后要等菜单真的收完，再拍第二张。
      //
      // 试过"轮询元素总数直到不再减少"来适配不同站点，行不通：页面自己一直在抖
      // （B站 首页有轮播与懒加载，元素总数常态波动），"稳定"永远达不到，每回都
      // 跑满 12 次轮询（1080ms）。所以回到固定时长 —— 但 600 这个数是实测出来的：
      // 轮询 B站 头部「收藏」下拉的收起耗时，3 轮分别是 491 / 496 / 522ms。
      // 想换更短的等待可以传 opts.settleMs。
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4 });
      await new Promise((r) => setTimeout(r, msOr(opts.settleMs, 600)));
      const snapWithout = await this.getTree(false, tid);
      if (!snapWithout || !snapWithout.tree) {
        return { ...out, error: 'snapshot_failed: 拿不到挪开鼠标后的语义树' };
      }
      const nodesWithout = treeDiff.flattenTree(snapWithout.tree);
      const diff = treeDiff.diffTree(nodesWithout, nodesWith);
      out.revealed = diff.revealed;
      out.hidden = diff.hidden;
      // revertMs=0 表示"别回撤，我要接着点" —— 这时把鼠标放回目标上，让菜单重新
      // 展开，调用方下一步可以直接点 revealed 里的东西。其余情况鼠标已经挪开了，
      // 天然就是"回撤"，不需要延迟定时器（原先那套 per-tab 定时器也因此删掉了）。
      //
      // 移回之后必须重新拍一张并把 id 重绑：菜单重开时 DOM 是新造的节点，id 全变
      // 了，直接返回刚才那批 id 的话，调用方点下去只会拿到 target_not_found。
      const revertMs = msOr(opts.revertMs, 1500);
      if (revertMs === 0) {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x, y: center.y });
        await new Promise((r) => setTimeout(r, msOr(opts.reopenMs, 350)));
        const snapBack = await this.getTree(false, tid);
        if (snapBack && snapBack.tree) {
          out.revealed = treeDiff.remapIds(out.revealed, treeDiff.flattenTree(snapBack.tree));
        }
      }
    } catch (e) {
      out.error = String((e && e.message) || e).slice(0, 200);
    }
    return out;
  }

  /**
   * ui.act 的外壳：唯一职责是**保证它一定会在有限时间内返回**。
   *
   * 为什么必须有这一层：`ui.act` 内部会 await CDP 命令（Input.dispatchMouseEvent /
   * Accessibility.getFullAXTree / DOM.getDocument），而这些命令在渲染进程主线程被
   * 占住时**永不返回**—— 事件要等 ack，ack 等主线程空出来。实测一个跑 while 循环
   * 的页面能让 ui.act 45 秒无回包（其余路径各自有 5s 超时并正确报错，见
   * shared/deadline.js 顶部）。后果不是"慢"，是 agent 的工具调用永久悬挂、
   * 整个会话死掉，且没有任何错误可看。
   *
   * 放在这一层而不是各个子路径里，是因为挂住的位置不止一个（AX handles、指针目标
   * 解析、拖拽按键分发都可能），逐个补等于逐个漏。
   */
  /**
   * 动作前后各拍一次页面指纹（只读、不写属性、不触发事件）。
   *
   * 探针失效一律返回 null 并让调用方跳过 —— 观测能力不足不能反过来让动作失败。
   * 三种失效都真实发生过：debugger 没 attach、主线程被占住导致 CDP 不返回、
   * 页面返回了 __err。全部走静默降级，但**绝不用 null 冒充"没变化"**：
   * diffProbe 对 null 显式返回 changed:null，回执里就不会出现 page_changed。
   */
  async _pageProbe(tid, action) {
    if (!pageProbe.shouldProbe(action)) return null;
    const view = this._getView(tid);
    if (!view) return null;
    try {
      const d = view.webContents.debugger;
      if (!d || typeof d.isAttached !== 'function' || !d.isAttached()) return null;
      // 1.5s 硬上限：主线程卡住时 sendCommand 永不返回，等它等于把 ui.act
      // 又挂死一次（这一层存在的全部意义就是不许挂）。
      const call = d.sendCommand('Runtime.evaluate', {
        expression: pageProbe.PAGE_PROBE_JS,
        returnByValue: true,
      });
      const timer = new Promise((r) => setTimeout(() => r(null), 1500));
      const r = await Promise.race([call.catch(() => null), timer]);
      const v = r && r.result && r.result.value;
      return v && !v.__err ? v : null;
    } catch (_e) {
      return null;
    }
  }

  /**
   * 问页面一句"你现在是不是 visible"。
   *
   * 为什么让页面自己报而不是主进程推断：能收信输入的条件就是 document 的可见性，
   * 而"窗口可见与否""显示过一次没有"只是与它相关的旁证 —— 相关不等于一致，
   * 猜错的代价是事件又被吞掉一次。哪天平台改了规则，这里跟着事实走。
   *
   * 和 _pageProbe 同一条降级规矩：量不到就返回 null，调用方按"没这个问题"处理。
   * 观测能力不足不能反过来让一个本来能成的动作失败。
   * 上限 800ms（比指纹的 1.5s 更短）：这一发要给**每一个**受信输入动作付一次，
   * 主线程被占住时它必须很快让路，否则 ui.act 的固有延迟会被我们的探针抬高一截。
   */
  async _visibilityState(tid) {
    const view = this._getView(tid);
    if (!view) return null;
    try {
      const d = view.webContents.debugger;
      if (!d || typeof d.isAttached !== 'function' || !d.isAttached()) return null;
      const call = d.sendCommand('Runtime.evaluate', {
        expression: '(function(){try{return String(document.visibilityState);}catch(e){return null;}})()',
        returnByValue: true,
      });
      const timer = new Promise((r) => setTimeout(() => r(null), 800));
      const r = await Promise.race([call.catch(() => null), timer]);
      const v = r && r.result && r.result.value;
      return typeof v === 'string' && v ? v : null;
    } catch (_e) {
      return null;
    }
  }

  /**
   * 让某一页**自认为在前台**：只补那发 CDP 焦点伪造，不动 z 序、不动窗口、不动 activeTab。
   *
   * 复用 _focusWebContents —— 它就是 AI_BROWSER_FOCUS=auto 的本体（"只伪造页面内焦点态，
   * 不抢真实窗口焦点"），产品每个活动页都在用它。这里不是新招，是把同一招给到那一页，
   * 让投得进模拟输入。实测（tools 探针，逐杠杆）：
   *   置顶（再 addChildView）→ document 照旧 hidden、事件照旧没
   *   webContents.focus() / remove+addChildView / setBounds / setBackgroundThrottling
   *     / invalidate / Page.setWebLifecycleState{active} → 全部无效
   *   Emulation.setFocusEmulationEnabled{enabled:true} → 一次就翻转，点击与键入都落到位
   *
   * **不做恢复**：这一招是粘的（关掉会让页面在每次动作里经历 visible→hidden→visible 的
   * 抖动，而站点正拿它决定"要不要暂停视频 / 要不要发曝光"），并且活动页本来就是这状态。
   * 拿不到视图 → false，调用方按"没修好"处理（然后如实失败）。
   */
  _emulatePageFocus(tid) {
    const view = this._getView(tid);
    if (!view || !isAlive(view)) return false;
    this._focusWebContents(view);
    return true;
  }

  /** 焦点策略（如实失败时要把原因说给调用方）。 */
  _focusPolicy() {
    return String(process.env.AI_BROWSER_FOCUS || 'auto').toLowerCase();
  }

  /**
   * 受信输入之前的那道闸：问一句 → 收不到就补一招 → 再问一句 → 还不行就给出失败回执。
   *
   * 存在的理由（2026-11-03 逐杠杆实测，全部记录在 shared/input_routing.cjs 顶部）：
   * 窗口从未显示过时，页面自报 visible 的唯一条件是它拿到过 CDP 焦点伪造；没拿到的页
   * 一律 hidden，而 Chromium 对 hidden 文档**丢弃**模拟输入 —— 发出去不报错、不排队、
   * 也不改投给别人（另一页的计数器一次都没涨，所以不是串台）。旧形态最坏的地方不是丢，
   * 是丢完还回 `{success:true, clicked_via:'cdp-click'}`。
   *
   * 补的那一招不是新机制：`_focusWebContents` 就是 AI_BROWSER_FOCUS=auto 的本体，
   * 产品对每个活动页每天都在用。这里把它给到"要操作但收不到输入"的那一页 ——
   * **不动 z 序、不动窗口、不动 activeTab、不动静音与会话归属**。
   *
   * 活动页也问；但 AI_BROWSER_FOCUS=never 只禁止焦点伪造，不强制 visibilityState
   * 变成 hidden。只有页面真实报告 hidden 才拒绝。观测失败（量不到）一律放行：探针能力不足不能反过来让一个
   * 本来能成的动作失败。
   *
   * @returns {Promise<object|null>} null = 放行；否则就是应当直接回给调用方的失败回执
   */
  async _inputGate(action, target, tid) {
    if (!inputRouting.trustedInputAction(action)) return null;
    let vis = await this._visibilityState(tid);
    if (inputRouting.needsVisibilityFix({ action, visibility: vis })) {
      this._emulatePageFocus(tid);
      // 补完再量一次：要的是事实，不是"我做了应该有用的那件事"。
      vis = await this._visibilityState(tid);
    }
    if (!inputRouting.shouldRefuse({ visibility: vis })) return null;
    return this._annotateActResult({
      success: false,
      error: inputRouting.notReceivableError({
        action, tabId: tid, visibility: vis, focusPolicy: this._focusPolicy(),
      }),
      ...(vis ? { visibility: vis } : {}),
      // 说清楚"什么都没发生"：调用方熟悉的旧回执是 success:true，不点破它就会照着
      // 旧经验重试，于是一次点击变成两次。
      input_blocked: true,
      action,
    }, action, target, tid);
  }

  /**
   * 语义级写操作：按「人看得见的字段名」填一个输入框，回执自带回读真相。
   *
   * 为什么不是 act 的一个新 action（2026-11-29）：act 是**动作原语**，契约是
   * "对一个 id 做一件事"；fill 是**任务意图**，契约是"这个字段真的等于这个值"。
   * 两者回执的语义不同 —— act 报 effect_state（动作发出去了没），fill 必须报
   * matched（回读值等不等于期望）。混进 act 会逼它带 expect/ read / by_label
   * 一堆参数，而 act 的 schema 已经逼近单工具预算上限。
   *
   * 三步都复用既有实现，不新写输入链路：
   *   1. getTree({subset:'interactive'}) → findField 按 label 找唯一可编辑节点；
   *   2. executeAction('setContent', id, {text}) —— 走 _inputViaCdp 的受信键形
   *      + 输入后 blur（阿里 SellOInput 那种 blur 才提交的表单层靠它）；
   *   3. executeAction('get_value', id) 回读，与期望值比对 → matched。
   *
   * 不点保存：fill 不知道哪个按钮是保存，也不该替调用方做业务决策。
   */
  async fill(field, value, tabId) {
    let basedOn = null;
    return fillEngine.runFill({
      getTree: async (tid) => {
        const r = await this.getTree(false, tid, { subset: 'interactive' });
        basedOn = r && r.observation ? r.observation.id : null;
        return r && r.tree;
      },
      setContent: (id, text) => this.executeAction('setContent', id, { text, ...(basedOn ? { based_on: basedOn } : {}) }, tabId),
      getValue: (id) => this.executeAction('get_value', id, {}, tabId),
    }, field, value, tabId);
  }

  async executeAction(action, target, params = {}, tabId) {
    const ms = actionDeadlineMs(action, params);
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const basedOn = params && params.based_on;
    const guarded = basedOn !== undefined && basedOn !== null;
    let observationCheck = null;

    const runObservationGuard = async () => {
      if (typeof basedOn !== 'string' || !basedOn) {
        return { status: 'stale', allowed: false, reason: 'invalid_observation_token', changes: [] };
      }
      const flush = await this._flushObservationWatcher(tid);
      const view = this._getView(tid);
      const state = this._observationState(tid, view, true);
      if (!flush.ready) {
        return { status: 'stale', allowed: false, reason: flush.reason || 'watcher_flush_failed', changes: [] };
      }
      return pageObservation.checkAction(state, {
        observationId: basedOn,
        tabId: tid,
        webContents: view && view.webContents,
        action,
        target,
      });
    };

    const rejectStaleObservation = (check) => {
      const stale = this._annotateActResult({
        success: false,
        dispatched: false,
        action,
        error: 'stale_observation: ' + check.reason + ' — refresh the page observation before retrying',
      }, action, target, tid);
      // This rejection is before browser input. Do not let generic action-result
      // heuristics turn a known non-dispatch into effect_state=unknown.
      return {
        ...stale,
        success: false,
        dispatched: false,
        effect_state: 'none',
        retry: 'refresh_observation',
        observation_check: check,
      };
    };

    if (guarded) {
      observationCheck = await runObservationGuard();
      if (!observationCheck.allowed) return rejectStaleObservation(observationCheck);
    } else {
      // Preserve the legacy unguarded call ordering exactly.
      this.touchTab(tid);
      const draftEffect = tabGroup.draftEffect(action);
      if (draftEffect) this._setDraft(tid, draftEffect === 'mark');
      this._spendStartupPrivilege();
    }

    const actionParams = { ...(params || {}) };
    delete actionParams.based_on;
    const addObservationCheck = (result) => observationCheck ? { ...result, observation_check: observationCheck } : result;
    // 本次动作的起始时刻：用来判断"有没有对话框是在这一次动作里被应答的"，
    // 并把结果写进回执（否则 agent 不知道点击中间弹过确认框）。
    const startedAt = Date.now();
    // 动作之前确认"对话框盯梢"是装着的。为什么在这儿：alert/confirm 十有八九由这一下
    // 点击触发，而盯梢依赖 Page 域**真的启用了**（事件才广播得出来）。没装上的话这一页
    // 会被原生 sheet 永久冻住，之后每条命令都以超时收场 —— 那才是 agent 眼里的"浏览器
    // 卡死"。已装上的 tab 这里只是一次集合查询；没装上的最多等 1.5s，而渲染器连一条
    // enable 都接不了单时，这个动作本来也做不成。
    // ER-010B §3A.4(c)/P3-09-03：动作前的补装请求统一走工厂请求路径
    // _requestEntryArming —— 它与动作分支里的 _ensurePageReady 解析到**同一条**
    // arming record、同一个 Page.enable attempt、同一条绝对预算（绝不二次发送）。
    // 判据用 wc 绑定的 _isDialogWatched（旧 Set.has(tid) 会让旧 wc 的记录误认新视图）。
    // 失败/超时与旧实现一样不拦截动作：await 的布尔结果只用来记账，不拿来改行为。
    if (!this._isDialogWatched(tid, this._getView(tid))) {
      const arming = this._requestEntryArming(tid, this._getView(tid));
      if (arming) { try { await arming; } catch (_) { /* 装不上：留给下一个时机，如实失败 */ } }
    }
    // 动作前先拍一张。为什么拍在 withDeadline 外面：deadline 只应该盖住动作
    // 本身，探针有它自己的 1.5s 上限，混进同一个预算会让"动作超时"和
    // "探针慢"两种完全不同的故障共用一个错误码。
    let idleSamples = [];
    if (pageProbe.shouldProbe(action)) {
      const first = await this._pageProbe(tid, action);
      if (first && typeof first.c === 'string') {
        idleSamples = [first];
        const gap = Math.max(20, Math.round(pageProbe.IDLE_WINDOW_MS / 3));
        for (let i = 0; i < 2; i++) {
          await new Promise((r) => setTimeout(r, gap));
          const one = await this._pageProbe(tid, action);
          if (one) idleSamples.push(one);
        }
      }
    }
    const probeBefore = await this._pageProbe(tid, action);
    const gate = await this._inputGate(action, target, tid);
    if (gate) return addObservationCheck(gate);

    if (guarded) {
      // The first guard rejects already-stale work before any action bookkeeping.
      // This second drain closes changes that arrived during Page arming, probes,
      // or the input gate; it is immediately before entering the action dispatcher.
      observationCheck = await runObservationGuard();
      if (!observationCheck.allowed) return rejectStaleObservation(observationCheck);
      this.touchTab(tid);
      const draftEffect = tabGroup.draftEffect(action);
      if (draftEffect) this._setDraft(tid, draftEffect === 'mark');
      this._spendStartupPrivilege();
    }

    try {
      const res = await withDeadline(
        this._executeActionInner(action, target, actionParams, tabId),
        ms,
        `action:${action}`
      );
      let out = this._annotateActResult(res, action, target, tid);
      if (probeBefore) {
        await new Promise((r) => setTimeout(r, pageProbe.settleMs(action)));
        const probeAfter = await this._pageProbe(tid, action);
        let postBaseline = null;
        if (probeAfter && typeof probeAfter.c === 'string') {
          await new Promise((r) => setTimeout(r, pageProbe.IDLE_WINDOW_MS));
          postBaseline = await this._pageProbe(tid, action);
        }
        out = pageProbe.applyProbe(out, probeBefore, probeAfter, action, { idleSamples, postBaseline });
      }
      const dlg = this._dialogSince(tid, startedAt);
      if (dlg) out = { ...out, dialog: dlg };
      if (action === 'click' && out && out.success && out.page_changed === false && target) {
        const w = await this._wrapperHint(tid, target).catch(() => null);
        if (w) out = { ...out, wrapper: w, effect_hint: wrapperHintText(w) };
      }
      return addObservationCheck(out);
    } catch (e) {
      if (e && e.__deadline) {
        const dlg = await this.recoverBlockedTab(tid).catch(() => null);
        return addObservationCheck(this._annotateActResult({
          success: false,
          error: dlg
            ? `blocked by a browser-level JS dialog (${dlg.type}) — it is a native sheet, not page DOM, and the page is frozen while it is open. It has been ${dlg.accept ? 'accepted' : 'dismissed'} automatically; re-read the tree before retrying.`
            : `${e.message} — the page's main thread is likely blocked; the action may have partially applied`,
          timed_out: true,
          deadline_ms: ms,
          action,
          ...(dlg ? { dialog: dlg, retry: 'verify_first' } : {}),
        }, action, target, tid));
      }
      throw e;
    }
  }

  /**
   * 动作回执的最终加工：补 effect_state / retry，以及 ref 过期诊断。
   *
   * 为什么集中在这一层而不是各分支里：_executeActionInner 有三十多处 return，
   * 逐个补等于逐个漏（这条教训在 ui.act 的超时兜底上已经吃过一次 —— 那里也是
   * 因为挂住的位置不止一个才上移到唯一出口）。唯一出口是唯一可靠的覆盖方式。
   */
  _annotateActResult(res, action, target, tid) {
    if (!res || typeof res !== 'object') return res;
    const extras = {};
    // 只有"目标找不到"这一种失败需要额外诊断 —— 其它错误跟 ref 无关。
    // 判定用 effect_state.js 导出的同一个函数，避免这里和分类器各写一套正则。
    const isTargetMiss = isTargetMissError(res.error);
    if (isTargetMiss && target) {
      try {
        const d = diagnoseMissingRef(target, this._refTracker(tid));
        extras.stale_ref = d.stale_ref;
        extras.ref_epoch = d.ref_epoch;
        extras.tree_epoch = d.tree_epoch;
        extras.ref_diagnosis = d.reason;
        // 具体的、可执行的下一步，直接给出来。诊断 hint 比通用错误文案更有用，
        // 所以这里覆盖 effect_hint 的位置由 withEffectState 之后合并。
        extras.ref_hint = d.hint;
        // 关键：ref 类失败一律不能算"照原样重试是安全的"。三种处境（过期 / 从没
        // 见过 / 树里有 DOM 里没有）都意味着**同一个调用再发一次一定还失败**，
        // 只是失败原因不同。effect_state 仍然是 none（确实没副作用），
        // 但 retry 必须改成 verify_first，否则等于告诉 agent"可以再来一遍"。
        extras.retry = 'verify_first';
      } catch (_) { /* 诊断失败不影响主回执 */ }
    }
    return withEffectState(res, extras);
  }

  /**
   * 「这个目标是不是个包着文字的容器」—— 是的话返回那段文字真正的归属节点。
   *
   * 为什么只在 click 且 page_changed=false 时才跑：这是"点不动"的信号，
   * 正常成功的点击没有理由再做一次页面扫描。诊断永远不能成为常开开销。
   * 任何异常/超时都吞掉（返回 null）：观测能力不足不能让动作本身失败。
   */
  async _wrapperHint(tid, target) {
    const js = wrapperHintExpr(target);
    const v = await withDeadline(this.evaluate(js, tid), 1500, 'wrapper_hint').catch(() => null);
    if (!v || !v.is_wrapper) return null;
    return v;
  }

  async _executeActionInner(action, target, params = {}, tabId) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { success: false, error: 'Tab not found' };
    // 本次动作的开始时刻。用来判断"这个新标签是不是**这次**动作打开的" ——
    // _openedTabs 里的条目可能来自更早的一次 window.open（例如 ui.evaluate 里
    // 调 el.click() 触发的那种：它没有经过 act，所以没人消费那条记录）。
    // 之前没有这个时间戳，陈旧条目会被下一次点击/悬停当成"我刚开了个标签"，
    // 导致 opened_tab 报一个与本次操作无关的 tab（实测：hover 报出上一次
    // 「进入学习」打开的 about:blank）。
    const actionStartedAt = Date.now();
    // press 是唯一不要求目标的动作：快捷键通常挂在 document/window 上（删除节点、
    // 撤销重做、取消选中），发给"当前焦点"就是正确语义。
    // drag 给了显式起点坐标（params.from）时同样不要求目标 —— "从空白处起拖"正是
    // 平移画布、框选这类操作的表达，而空白画布上根本没有可寻址的元素。
    // wheel 也不要求目标：不指定就落在视口中心（缩放画布正是这样用的）。
    const hasExplicitDragFrom = action === 'drag' && params.from && Number.isFinite(Number(params.from.x));
    const targetOptional = action === 'press' || action === 'wheel' || hasExplicitDragFrom;
    if (!target && !targetOptional) return { success: false, error: 'No target' };
    target = target || '';

    // target 形状体检：传了可见文字（"发布"）而不是 data-ai-id 时，这里就明说。
    // 否则要等到 `[data-ai-id="发布"]` 查空，回一句不带方向的
    // "Target not found"，调用方很难想到真正原因是形状错了。
    if (target) {
      // upload 额外接受 CSS 选择器：上传控件经常没有 data-ai-id（纯 div 的
      // 「本地上传」），只能靠选择器定位。其它动作仍只认 ref —— 放行一个
      // 它们解析不了的选择器，只会把失败推到更远、信息更少的地方。
      const shapeErr = refGuard.refShapeError(target, { allowSelector: action === 'upload' });
      if (shapeErr) return { success: false, error: shapeErr, method: 'bad-target-shape' };
    }

    // 只读分支：取 node.value 的完整内容（树里只给前 200 code point）。
    // 不聚焦、不触发 input/change、不改页面，也不走输入动作的 fallback。
    if (action === 'get_value') return await this._getValue(view, target, params, tid);

    // CDP 受信输入优先（像人操作：受信点击/键盘/文本，对任何框架通用），
    // 无 debugger 时回退 preload 合成事件。
    if (action === 'click') {
      // Click is a single trusted-input transaction. No failed preparation,
      // target check or partial dispatch may fall through to preload .click().
      let fpMode;
      let readinessReason;
      try {
        const gate = await this._targetAwareGate(view, action, target, tid, { diagnostics: true });
        fpMode = typeof gate === 'string' ? gate : gate.mode;
        readinessReason = typeof gate === 'object' && gate ? gate.reason : undefined;
      } catch (e) {
        return {
          success: false,
          clicked_via: 'none',
          click_outcome: 'unavailable_before_dispatch',
          error: 'cdp-unavailable: click readiness check failed — ' + String((e && e.message) || e).slice(0, 160),
        };
      }
      if (fpMode === 'closed') {
        return {
          success: false,
          clicked_via: 'none',
          click_outcome: 'unavailable_before_dispatch',
          ...(readinessReason ? { readiness_reason: readinessReason } : {}),
          error: 'cdp-unavailable: click readiness gate closed' + (readinessReason ? ' (' + readinessReason + ')' : '') + '; no input was dispatched',
        };
      }

      if (fpMode !== 'fast') {
        try {
          await this._ensureAxHandles(view, tid);
        } catch (e) {
          return {
            success: false,
            clicked_via: 'none',
            click_outcome: 'unavailable_before_dispatch',
            error: 'cdp-unavailable: click target preparation failed — ' + String((e && e.message) || e).slice(0, 160),
          };
        }
      }

      // URL selection is resolution only. It returns an expression for the
      // uniquely matched anchor; the same trusted pointer path performs input.
      let targetExpr = null;
      let matchedUrl = null;
      if (params.url) {
        let resolved;
        try {
          resolved = await this._resolveClickByUrl(view, target, params.url, tid);
        } catch (e) {
          return {
            success: false,
            clicked_via: 'none',
            click_outcome: 'target_missing',
            error: 'url_target_resolution_failed: ' + String((e && e.message) || e).slice(0, 160),
          };
        }
        if (!resolved || resolved.success !== true || typeof resolved.target_expr !== 'string') {
          return {
            success: false,
            clicked_via: 'none',
            click_outcome: 'target_missing',
            error: (resolved && resolved.error) || 'url_target_missing: no unique matching link',
          };
        }
        targetExpr = resolved.target_expr;
        matchedUrl = resolved.matched || params.url;
      }

      let dispatch;
      try {
        dispatch = params.at
          ? await this._cdpPointerTarget(view, 'click', target, tid, targetExpr, params.at)
          : await this._cdpPointerTarget(view, 'click', target, tid, targetExpr);
      } catch (e) {
        // An unexpected exception from the dispatcher cannot prove that no
        // input escaped. Treat it as unknown and never send a second click.
        dispatch = {
          status: 'partial_or_unknown',
          reason: String((e && e.message) || e).slice(0, 160),
        };
      }

      if (dispatch && dispatch.status === 'dispatched') {
        const opened = await this._awaitOpenedTab(tid, params.keep_tab === true, actionStartedAt, params, target);
        return {
          success: true,
          clicked_via: dispatch.clicked_via || 'cdp-click',
          click_outcome: 'dispatched',
          target,
          ...(matchedUrl ? { matched: matchedUrl } : {}),
          opened_tab: opened,
        };
      }

      const status = dispatch && dispatch.status;
      const reason = dispatch && dispatch.reason ? String(dispatch.reason).slice(0, 180) : 'no dispatch receipt';
      if (status === 'blocked') {
        return {
          success: false,
          clicked_via: 'none',
          click_outcome: 'blocked',
          error: 'click_blocked: pointer hit test did not reach the requested target (' + reason + ')',
          ...(dispatch.hit_test ? { hit_test: dispatch.hit_test } : {}),
        };
      }
      if (status === 'target_missing') {
        return {
          success: false,
          clicked_via: 'none',
          click_outcome: 'target_missing',
          error: 'target_not_found: ' + reason,
          ...(dispatch.hit_test ? { hit_test: dispatch.hit_test } : {}),
        };
      }
      if (status === 'partial_or_unknown') {
        return {
          success: false,
          clicked_via: 'unknown',
          click_outcome: 'partial_or_unknown',
          retry: 'verify_first',
          error: 'click_dispatch_unknown: input dispatch may have partially applied (' + reason + ')',
          ...(dispatch.hit_test ? { hit_test: dispatch.hit_test } : {}),
        };
      }
      return {
        success: false,
        clicked_via: 'none',
        click_outcome: 'unavailable_before_dispatch',
        error: 'cdp-unavailable: trusted click was not dispatched (' + reason + ')',
      };
    } else if (action === 'hover') {
      // Hover retains its existing non-transactional behavior; the strict
      // no-fallback contract above is specifically for click side effects.
      const fpMode = await this._targetAwareGate(view, action, target, tid);
      if (fpMode !== 'closed') {
        try {
          if (fpMode !== 'fast') await this._ensureAxHandles(view, tid);
          const via = await this._cdpPointerTarget(view, action, target, tid);
          if (via) {
            const opened = await this._awaitOpenedTab(tid, params.keep_tab === true, actionStartedAt, params, target);
            return { success: true, clicked_via: via, target, opened_tab: opened };
          }
        } catch (e) { /* hover has no click transaction to duplicate */ }
      }
    } else if (action === 'type' || action === 'setContent' || action === 'clear') {
      // ER-010B Phase A：与 click 同一条目标感知闸门（fast 跳过准备 / legacy 原样 /
      // closed 直落 preload，绝不做 AX/DOM CDP 准备）。
      const fpMode = await this._targetAwareGate(view, action, target, tid);
      if (fpMode !== 'closed') {
        try {
          if (fpMode !== 'fast') await this._ensureAxHandles(view, tid);
          // clear 也走 CDP 受信输入链路（空文本即清空+校验）。顶层预加载 clear 用
          // innerHTML="" 只对顶层元素生效；OOPIF 子帧元素 querySelector 命中不到，
          // clear 会静默落空。路由到这里后 OOPIF 走 _clearInFrame(execCommand
          // selectAll+delete)，顶层走 _selectAllFallback+受信 Delete，均带校验。
          // 语义分工（此前 type 与 setContent 完全等价，都是整篇替换 —— 插入话题
          // 标签后再输入正文会把标签清掉，无法续写）：
          //   type       = 在光标处追加（默认末尾），不碰已有内容
          //   setContent = 整篇替换（全选 → 删除 → 输入）
          //   clear      = 全选删除
          // 想重填一个输入框请显式 setContent（或先 clear 再 type）。
          const r = await this._inputViaCdp(
            view,
            target,
            action === 'clear' ? '' : (params.text || ''),
            tid,
            { replace: action !== 'type', at: params.at || 'end' }
          );
          if (r) return r;
        } catch (e) { /* fall through to preload */ }
      }
    } else if (action === 'paste') {
      // 富文本粘贴：把 text/html 经合成 ClipboardEvent 送进编辑器，Draft.js /
      // ProseMirror / Quill 的粘贴处理器会完成格式转换（与真人粘贴等效）。
      // 支持 OOPIF 子帧（B站 read-editor 那种 ui.evaluate 到不了的上下文）。
      // ER-010B Phase A：同一条目标感知闸门（fast/legacy/closed 三态，语义同 click）。
      const fpMode = await this._targetAwareGate(view, action, target, tid);
      if (fpMode !== 'closed') {
        try {
          if (fpMode !== 'fast') await this._ensureAxHandles(view, tid);
          const r = await this._pasteViaCdp(view, target, params, tid);
          if (r) return r;
        } catch (e) { /* fall through to preload */ }
      }
    } else if (action === 'upload') {
      // 路径闸门（存在性 / 大小 / 敏感位置）。判据在 shared/upload_guard.cjs：
      // 这条动作能把本机任意文件塞进站点，是"读本地文件"的原语，必须拦。
      const gate = uploadGuard.checkUploadPath(params.file || '');
      if (!gate.ok) return { success: false, error: gate.error, hint: gate.hint };
      const file = gate.path;
      // This action proves file selection only. The application may still need
      // a submit/confirm step, and server persistence is a separate observation.
      // Keep `uploaded` as the legacy filename field while adding an explicit receipt.
      const fileSelectedReceipt = (result) => ({
        ...result,
        file_selected: true,
        upload_stage: 'input_selected',
        upload_completion: 'unverified',
        selection_method: result.selection_method || result.method || 'cdp',
        ...(Number.isFinite(gate.size) ? { upload_bytes: gate.size } : {}),
        ...(gate.sensitive_override ? { sensitive_override: true } : {}),
      });
      const uncertainSelectionReceipt = (result) => ({
        ...result,
        success: false,
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        ...(Number.isFinite(gate.size) ? { upload_bytes: gate.size } : {}),
        ...(gate.sensitive_override ? { sensitive_override: true } : {}),
      });
      try {
        await this._ensureAxHandles(view, tid);
        const r = await this._uploadViaCdp(view, target, file, tid);
        if (r && r.success === true) return fileSelectedReceipt(r);
        if (r && r.selection_outcome === 'unknown') return uncertainSelectionReceipt(r);
        // null means no top-level file input object was found and no file-set
        // command was attempted; only this proven no-op may use the frame path.
      } catch (e) { /* pre-selection preparation failed; frame lookup is still safe */ }
      // CDP DOM.setFileInputFiles cannot reach OOPIF inputs; only a proven
      // no-op from the top-frame lookup may proceed to the frame-local route.
      try {
        const r = await this._uploadViaFrameJs(view, target, file, tid);
        if (r && r.success === true) return fileSelectedReceipt(r);
        if (r && r.selection_outcome === 'unknown') return uncertainSelectionReceipt(r);
        if (r) return r;
      } catch (e) {
        return uncertainSelectionReceipt({
          method: 'frame-file-inject',
          error: 'frame file selection failed with an unknown side-effect state: ' + String((e && e.message) || e).slice(0, 160),
        });
      }
      // 无 CDP 时 preload 无法真正赋值文件（受安全限制），返回失败让 agent 感知。
      return { success: false, error: 'Upload requires CDP (input file set) — no file input found for target ' + JSON.stringify(String(target || '')) };
    } else if (action === 'stroke') {
      try {
        return await this._cdpStroke(view, target, params, tid);
      } catch (e) {
        return { success: false, stroke_outcome: 'partial_or_unknown', error: 'stroke interrupted; verify the canvas before retrying: ' + String((e && e.message) || e).slice(0, 160) };
      }
    } else if (action === 'drag') {
      try {
        const r = await this._cdpDrag(view, target, params, tid);
        if (r) return { ...r, opened_tab: null };
      } catch (e) {
        return { success: false, error: String((e && e.message) || e).slice(0, 200), opened_tab: null };
      }
      // 拖拽没有 preload 等价物：合成 PointerEvent 不被采用 Pointer Capture 的
      // 应用信任（实测 React Flow 上 moved 恒为 0），因此明确报错而不是假装成功。
      return { success: false, error: 'Drag requires CDP — the debugger is not attached to this tab' };
    } else if (action === 'wheel') {
      try {
        const r = await this._cdpWheel(view, target, params, tid);
        if (r) return { ...r, opened_tab: null };
      } catch (e) {
        return { success: false, error: String((e && e.message) || e).slice(0, 200), opened_tab: null };
      }
      return { success: false, error: 'wheel requires CDP — the debugger is not attached to this tab' };
    } else if (action === 'press') {
      try {
        const r = await this._cdpPress(view, target, params, tid);
        if (r) return { ...r, opened_tab: null };
      } catch (e) {
        return { success: false, error: String((e && e.message) || e).slice(0, 200), opened_tab: null };
      }
      return { success: false, error: 'press requires CDP — the debugger is not attached to this tab' };
    }

    const preloadRes = await this._executeViaPreload(action, target, params, tid);
    // preload 只在**顶层文档**里查 data-ai-id。目标住在跨进程帧里时，它必然
    // 报 Target not found —— 而树里明明有那个 ref（focus 就是这样：click/type
    // 各自有 OOPIF 分支，focus 没有）。这里补一次帧内原生动作，只在"找不到"
    // 时触发，不去抢其它失败原因的处理权。
    if (preloadRes && preloadRes.success === false && isTargetMissError(preloadRes.error)) {
      const inFrame = await this._actInOwningFrame(view, action, target, tid);
      if (inFrame) return inFrame;
    }
    // preload 合成点击也可能触发 window.open → 新 tab，同样回报 opened_tab。
    if (action === 'click' && preloadRes && preloadRes.success) {
      preloadRes.opened_tab = await this._awaitOpenedTab(tid, params.keep_tab === true, actionStartedAt, params, target);
      // 路径可区分：CDP 受信点击报 clicked_via='cdp-click'，回退路径报
      // 'preload-click'。两种都只报 success 的话，agent（和人）无从判断这一下
      // 到底是真实输入还是合成事件 —— 双发 bug 正是靠这个字段才暴露出来的。
      preloadRes.clicked_via = 'preload-click';
    }
    return preloadRes;
  }

  // === 帧内焦点操作（跨进程子帧里那些"preload 够不到"的动作）===
  // 只处理 focus；click 必须经过真实鼠标输入，绝不在页面脚本里模拟。
  // 为什么不在这里补 type/paste/upload：它们各自有 OOPIF 分支（受信输入、
  // 合成 ClipboardEvent、DOM.setFileInputFiles），抢过来只会绕开那些更可靠的实现。
  async _actInOwningFrame(view, action, target, tabId) {
    // focus 是状态操作，不依赖用户激活；click 绝不能走这里，因为 frame 内
    // el.click() 产生的是合成事件，window.open 等浏览器能力不会因此获准。
    if (action !== 'focus') return null;
    let frame = null;
    try { frame = await this._owningFrameFor(view, target, tabId); } catch (_) { frame = null; }
    if (!frame) return null;
    const js = `(function(){
      var el=${findRefExpr(JSON.stringify(String(target)))};
      if(!el) return {__miss:true};
      try{ el.scrollIntoView({block:'nearest',behavior:'instant'}); }catch(e){}
      try{ el.focus(); }catch(e){}
      return {success:true, focused: document.activeElement===el};
    })()`;
    try {
      const r = await frame.executeJavaScript(js);
      if (!r || r.__miss) return null;
      if (r.success === false) return { success: false, error: r.error || 'frame action failed', method: 'frame-js' };
      return { success: true, target, method: 'frame-js', focused: r.focused !== false };
    } catch (e) {
      return null;
    }
  }

  // === 只读取全量 node.value（ui.act {action:'get_value'}）===
  // 语义树里 node.value 只给前 200 Unicode code point；超长的节点带
  // value_fetch 提示，调用方用它取全量（支持 offset/limit 分页）。
  // 严格只读：不聚焦、不派发 input/change、不改 DOM，也不走输入动作 fallback。
  async _getValue(view, target, params, tabId) {
    const p = params || {};
    const offset = Math.max(0, Number(p.offset) || 0);
    const limit = (p.limit === undefined || p.limit === null) ? undefined : Number(p.limit);
    // target 经 JSON.stringify 变成双引号 JS 字面量，拼进单引号选择器里 —— 无法
    // 通过 target 内容跳出字符串。
    const js =
      "(function(){"
      + "var el=" + findRefExpr(JSON.stringify(String(target))) + ";"
      + "if(!el)return {__miss:true};"
      + "var tag=(el.tagName||'').toUpperCase();"
      + "if(tag==='INPUT'){var ty=String(el.type||'').toLowerCase();"
      + "if(ty==='password')return {__sensitive:'password'};"
      + "if(ty==='file')return {__sensitive:'file'};"
      + "return {text:el.value==null?'':String(el.value)};}"
      + "if(tag==='TEXTAREA')return {text:el.value==null?'':String(el.value)};"
      + "if(tag==='SELECT'){var o=el.selectedOptions&&el.selectedOptions.length?el.selectedOptions[0]:null;"
      + "return {text:o?String(o.value||o.textContent||''):String(el.value||'')};}"
      + "if(el.isContentEditable===true||(el.getAttribute&&el.getAttribute('contenteditable')==='true'))"
      + "return {text:String(el.innerText||el.textContent||'')};"
      + "if(typeof el.value==='string')return {text:el.value};"
      + "return {text:String(el.innerText||el.textContent||'')};"
      + "})()";

    const run = async () => {
      // OOPIF：在所属子帧上下文里执行（顶层 querySelector 看不到跨进程 iframe）。
      if (/^axf-/.test(target)) {
        const frame = await this._owningFrame(view, target);
        if (frame) {
          try { return await frame.executeJavaScript(js); } catch (e) { /* fall through */ }
        }
      }
      try { return await this.evaluate(js, tabId); } catch (e) { return null; }
    };

    let raw = await run();
    if (!raw || raw.__miss) {
      // AX 读层的 handle 是按需 stamp 的（ensureHandles）—— 从未 act 过的节点
      // DOM 上可能还没有 data-ai-id。补一次再读，仍没有才报 not found。
      await this._ensureAxHandles(view, tabId);
      raw = await run();
    }
    if (!raw || raw.__miss) return { success: false, error: 'target_not_found: no element with data-ai-id=' + String(target) };
    if (raw.__sensitive) return { success: false, error: 'sensitive_value_not_readable: input[type=' + raw.__sensitive + '] is never exposed' };
    if (typeof raw.text !== 'string') return { success: false, error: 'target_has_no_value' };
    const sliced = valueContract.getValueResult(raw.text, offset, limit);
    return { success: true, target, ...sliced };
  }

  // #3 helper: read & clear the "new tab opened by this source tab" entry.
  // Returns { id, url } or null. Unless keep===true, auto-activates the new tab.
  //
  // startedAt（可选）：本次动作的开始时刻。只有**在这之后**记录的条目才算
  // "这次动作开的"。没有它时，任何没被 act 消费的记录（例如 ui.evaluate 里
  // el.click() 触发的 window.open）会一直挂在 map 里，被下一次点击/悬停
  // 误当成"刚开的标签"。陈旧条目在读取时顺带清掉，避免长期堆积。
  _consumeOpenedTab(tid, keep, startedAt) {
    const entry = this._openedTabs.get(tid);
    this._openedTabs.delete(tid);
    const mine = pickOpenedTab(entry, startedAt);
    if (!mine) return null;
    // 「自动跟随」是**目标**跟过去，不是**视野**跟过去：
    //   - 人在看这一页（opener 就是可见 tab）→ 照浏览器惯例把新标签切出来；
    //   - opener 是后台页 → 只把调用方的目标挪过去（ws 层据回执 opened_tab 绑定），
    //     人眼前的页面一动不动。
    // 这条以前是无条件 setActive，等于"agent 点任何 target=_blank 的链接，
    // 用户的视野就被拽走一次"。
    if (keep !== true && tid === this.activeTab) this.setActive(mine.id);
    // 记录里的 url 是**建标签那一刻**的值。window.open("") 这条路上它永远是
    // 'about:blank' —— 真实地址由随后的 ai:window_open_nav 才载入。直接回
    // 'about:blank' 会让 agent 以为"打开了个空白页"，这恰恰是当初那个 bug 的样子。
    // 所以这里读一次实时 URL：已经导航了就用真地址，还没导航就明说 pending。
    let url = mine.url;
    let pending = false;
    try {
      const view = this._getView(mine.id);
      const live = isAlive(view) ? view.webContents.getURL() : null;
      if (live && live !== 'about:blank') url = live;
      // 仍然没有真实地址（占位页还没被导航）→ 明说 pending，而不是回一个
      // 看起来像"空白页"的 about:blank。
      if (!url || url === 'about:blank') pending = true;
    } catch (_) { /* 读不到就维持记录里的值 */ }
    const out = { id: mine.id, url };
    if (pending) out.url_pending = true;
    return out;
  }

  /**
   * 点完**等一下**再收新标签记录（只给 click 用）。
   *
   * 为什么需要：实测（见 shared/opened_tab.js 顶部）点击派发后 105~119ms 才出现
   * 新标签，而 act 在 10~15ms 就返回了 —— 回执里的 `opened_tab: null` 是**错的**，
   * agent 会据此认为"点了没反应"，然后重试。
   *
   * 代价：不开标签的点击会等满宽限窗口（默认 150ms，可关）。所以这里是
   * 「先看一眼，有就立刻返回」，只有确实没有记录时才进入轮询。
   */
  async _awaitOpenedTab(tid, keep, startedAt, params, target) {
    const graceMs = openedTabGraceMs(params);
    // 快路径 1：已经有属于本次动作的记录，零等待。
    if (pickOpenedTab(this._openedTabs.get(tid), startedAt) || graceMs <= 0) {
      return this._consumeOpenedTab(tid, keep, startedAt);
    }
    const view = this._getView(tid);
    // 快路径 2：本 tab 已经开始原地导航 —— 站内跳转不会同时开新标签，别等。
    // 这一类（点链接跳走）是最高频的点击，跳过它等于让绝大多数点击零额外成本。
    if (isAlive(view) && view.webContents.isLoading()) {
      return this._consumeOpenedTab(tid, keep, startedAt);
    }
    // 快路径 3：目标不是链接 → 不等。
    // 实测代价：等待是加在**每一个**点击上的，点段落这种不导航的点击从 7ms 变成
    // 261ms。而"点开新标签"在实际站点上几乎都发生在 <a> 上（window.open 的按钮
    // 弹层也存在，但少），所以用 tagName 做闸门：探一次开销约几毫秒，换来把
    // 250ms 的税从绝大多数点击上摘掉。
    // 非链接的弹层场景由调用方显式传 opened_tab_wait_ms 打开等待。
    const explicitWait = params && params.opened_tab_wait_ms !== undefined && params.opened_tab_wait_ms !== null;
    if (!explicitWait && !(await this._targetIsLink(view, target, tid))) {
      return this._consumeOpenedTab(tid, keep, startedAt);
    }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      if (pickOpenedTab(this._openedTabs.get(tid), startedAt)) break;
      // 等待期间页面开始导航了，同样立刻收工。
      if (view && view.webContents.isLoading()) break;
    }
    return this._consumeOpenedTab(tid, keep, startedAt);
  }

  /**
   * 目标是不是 <a>。只用于决定"要不要为开新标签等一会儿"。
   *
   * 探不到（元素已被 SPA 重渲染掉、帧不可达）一律按"不是链接"处理：
   * 宁可少等一次（回到原来的漏报），也不要为一个不确定的目标付 250ms。
   */
  async _targetIsLink(view, target, tid) {
    if (!view || !target) return false;
    try {
      const owning = await this._owningFrameFor(view, target, tid);
      const expr = `(function(){var el=${findRefExpr(JSON.stringify(String(target)))};` +
        `return el?String(el.tagName||'').toUpperCase():null;})()`;
      // 用 this.evaluate（与 _owningFrameFor 同一口径：直接给值），不要用
      // _evaluateViaCdp —— 那里回的是 {result:{value}} 包裹，比一次就永远判成
      // "不是链接"，闸门形同虚设（第一版就踩了这个）。
      const tag = owning ? await owning.executeJavaScript(expr) : await this.evaluate(expr, tid);
      return tag === 'A';
    } catch (_) {
      return false;
    }
  }

  // #2: 按目标 URL 定位并点击顶层文档里的链接 —— 通用替代"猜卡片里的 <a>"。
  // 命中后在页面上下文执行；跨源 frame 的 URL 点击入口在 executeAction 处拒绝，
  // 因为它必须经过真实指针输入，不能退化为合成 click。
  async _resolveClickByUrl(view, target, url, tabId) {
    if (!view || !url) return { success: false, error: 'url_target_missing: no url provided' };
    const owning = await this._owningFrameFor(view, target, tabId);
    const rootExpr = findRefExpr(JSON.stringify(String(target)));

    // Resolve across open shadow roots. Equal-best matches are ambiguous and
    // deliberately rejected instead of choosing the first link in DOM order.
    const buildResolver = (returnElement) => {
      const tail = returnElement ? 'return ties===1?best:null;' : 'return {found:ties===1,ties:ties,matched:matched};';
      return '(function(){var root=' + rootExpr + ';if(!root)return null;' +
        'var url=' + JSON.stringify(String(url)) + ',best=null,bestScore=0,ties=0,matched="";' +
        'var score=function(h){if(h===url)return 3;' +
        'var hp=String(h).split("#")[0].split("?")[0],up=String(url).split("#")[0].split("?")[0];' +
        'if(hp===up)return 2;if(String(h).indexOf(url)>0||String(url).indexOf(h)>0)return 1;return 0;};' +
        'var inspect=function(a){if(!a||String(a.tagName||"").toUpperCase()!=="A")return;' +
        'var h=a.href||"";if(!h)return;var n=score(h);if(!n)return;' +
        'if(n>bestScore){best=a;bestScore=n;ties=1;matched=h;}else if(n===bestScore){ties++;}};' +
        'var walk=function(r){try{if(r.matches&&r.matches("a[href]"))inspect(r);}catch(e){}' +
        'var links=[];try{links=r.querySelectorAll("a[href]");}catch(e){}' +
        'for(var i=0;i<links.length;i++)inspect(links[i]);' +
        'var all=[];try{all=r.querySelectorAll("*");}catch(e){}' +
        'for(var j=0;j<all.length;j++){if(all[j].shadowRoot)walk(all[j].shadowRoot);}};' +
        'walk(root);' + tail + '})()';
    };

    const infoExpr = buildResolver(false);
    const targetExpr = buildResolver(true);
    const result = owning
      ? await owning.executeJavaScript(infoExpr)
      : await this._evaluateViaCdp(view, infoExpr);

    if (!result || result.found !== true) {
      if (result && result.ties > 1) {
        return { success: false, error: 'url_target_ambiguous: multiple equally matching links; use the link target ref' };
      }
      return { success: false, error: 'url_target_missing: no link matches url: ' + url };
    }
    return {
      success: true,
      target_expr: targetExpr,
      matched: result.matched || url,
    };
  }

  async _executeViaPreload(action, target, params, tabId) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { success: false, error: 'Tab not found' };

    return new Promise((resolve, reject) => {
      const id = ++this._requestId;
      this._pendingRequests.set(id, { resolve, reject, tabId: tid, kind: 'action' });
      view.webContents.send('ai:action', { action, target, params, id });
      setTimeout(() => {
        if (this._pendingRequests.has(id)) {
          this._pendingRequests.delete(id);
          resolve({ success: false, error: 'Action timeout' });
        }
      }, 5000);
    });
  }

  async getFocused(tabId) {
    const result = await this.getTree(true, tabId);
    return result?.tree?.focused_element_id || null;
  }

  async evaluate(js, tabId, opts = {}) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) throw new Error('Tab not found');

    // OOPIF routing. Two ways in, explicit beats implicit:
    //   opts.frameRef  — caller passes the axf-... ref directly. Reliable:
    //     works no matter how the JS string was built.
    //   literal match  — the old behavior: /data-ai-id="(axf-...)/ inside the
    //     JS source. Kept for compatibility, but it is a trap: a caller that
    //     builds the selector by concatenation ('[data-ai-id="' + ref + '"]')
    //     produces no literal, routing silently does not happen, and the
    //     top-frame evaluate returns null for an element that exists.
    //     Hit for real during the P1-2 rollout.
    const frameRef = opts.frameRef || (/data-ai-id="(axf-\d+-\d+)"/.exec(js) || [])[1];
    if (frameRef) {
      const frame = await this._owningFrame(view, frameRef);
      if (frame) {
        try { return await frame.executeJavaScript(js.startsWith('(') ? js : `(function(){return ${js};})()`); }
        catch (e) {
          // 帧找到了、但脚本自己抛了异常。不能继续走下面的 frame_not_found ——
          // 那会把"脚本报错"误报成"引用失效"，把调用方引到"反复重读树"的死路上。
          // 实测踩过：上传脚本里一个 TypeError 被包装成 frame_not_found，白查了半天。
          if (opts.frameRef) {
            throw new Error('frame_eval_failed: ' + String((e && e.message) || e).slice(0, 300));
          }
          /* 自动推导出的 ref：允许回落到顶层路径 */
        }
      }
      // 显式给了 frameRef 却找不到帧：不能静默落到顶层 —— 调用方会拿到 null
      // 并以为"元素不存在"。明说是路由失败。
      if (opts.frameRef) {
        throw new Error('frame_not_found: no cross-process frame owns ' + String(opts.frameRef)
          + ' — the ref may be stale (page re-rendered). Re-read the tree and retry.');
      }
    }
    // 只有一条路：CDP Runtime.evaluate（页面的主世界，与页面自己的 JS 同权限）。
    //
    // ⚠️ 2026-10-31 删掉了原来的 `catch { return this._evaluateViaPreload(...) }`。
    // 那个 catch 把**页面脚本自己抛的异常**当成"CDP 不可用"，于是任何会抛错的
    // 表达式都会被拿到 preload 用 Node 的 eval 重跑一次。实测
    //   Function('return globalThis["pro"+"cess"].version')()
    // 拿到 "v20.18.3" —— 页面 → 宿主代码执行。guards.js 的正则只是字面量黑名单，
    // 拆词拼接即可绕过，所以"留一条降级路"不是安全选项。
    try {
      return await this._evaluateViaCdp(view, js);
    } catch (e) {
      // 分类后**如实**抛出：脚本错就说脚本错（调用方该改脚本），环境错才说环境错。
      // 判据在 shared/eval_route.cjs（纯函数，表驱动单测钉住每种消息）。
      const r = evalRoute.evalFailureResult(e);
      const err = new Error(
        r.error.code === 'script-error' ? r.error.message : r.error.message + ' — ' + r.error.hint
      );
      err.code = r.error.code;
      err.hint = r.error.hint;
      err.retryable = r.error.retryable;
      throw err;
    }
  }

  // Execute JS via chromedebugger + Runtime.evaluate on a per-tab webContents.
  async _evaluateViaCdp(view, js) {
    const wc = view.webContents;
    const dbg = wc && wc.debugger;
    if (!dbg || typeof dbg.isAttached !== 'function') throw new Error('no-cdp');
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
    } catch (e) {
      // Already attached (e.g. by the network monitor); reuse the same session.
    }
    const cmd = dbg.sendCommand('Runtime.evaluate', {
      expression: js,
      returnByValue: true,
      // awaitPromise:true —— 调用方在页面里写 async/await 是常态（等一个请求、
      // 等一帧渲染、等编辑器提交），此前是 false，于是 async IIFE 原样返回
      // 一个 Promise 对象，序列化后调用方看到 **{}**，会以为"页面什么都没
      // 返回"。实测症状：往掘金标签框写"已选中"的探测脚本明明 await 了网络
      // 响应，回执却是空对象，据此得出"标签没选上"的错误结论。
      // 对非 thenable 表达式此参数无副作用（CDP 直接返回值本身）。
      awaitPromise: true,
    });
    const timeout = new Promise((_, rej) =>
      setTimeout(() => rej(new Error('cdp evaluate timeout')), 5000));
    const res = await Promise.race([cmd, timeout]);
    if (res && res.exceptionDetails) {
      const ex = res.exceptionDetails.exception;
      const msg = (ex && (ex.description || ex.value)) || res.exceptionDetails.text || 'evaluate error';
      throw new Error(String(msg).slice(0, 300));
    }
    const r = res && res.result;
    if (r && r.subtype === 'error') throw new Error(String(r.description || 'evaluate error').slice(0, 300));
    return r ? r.value : undefined;
  }

  // === CDP 受信输入（通用化，无框架特判）===
  // 任何网页/富文本/编辑器（Draft、ProseMirror、Quill、antd、shadcn…）都无需
  // 专项适配：点击/键盘/文本全部走 Chromium 真实输入管线（受信事件），等价于
  // 真实用户操作。识别层面只判断"是不是可编辑区"（contenteditable / input /
  // textarea），不嗅探任何框架类名；失败只返回错误让 agent 重新读取重试。

  _canCdp(view) {
    try {
      const d = view && view.webContents && view.webContents.debugger;
      return !!(d && typeof d.isAttached === 'function' && d.isAttached());
    } catch(e) { return false; }
  }

  async _cdpKey(inputCmd, p, opts) {
    // 「按键的默认动作」要的是 keypress，不是 keydown。决策本身抽在
    // shared/key_dispatch.cjs（纯函数，可单测），这里只负责按计划派发。
    // 两种语义：
    //   opts.activate = true  （ui.act press 用）→ 带 text 的 keyDown，产生默认动作
    //   否则（type 里的段间换行/删除）→ 保持 rawKeyDown，行为不变
    const plan = keyDispatchPlan(p, opts);
    const base = {
      windowsVirtualKeyCode: p.vk,
      nativeVirtualKeyCode: p.vk,
      code: p.code,
      key: p.key,
      text: p.text || '',
      modifiers: p.mod || 0,
    };
    if (plan.type === 'keyDown') {
      // keyDown 带 text：一次派发同时产出 keydown 与 char，等价真实按键。
      await inputCmd('Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: plan.text });
    } else {
      await inputCmd('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
      // CDP 的 rawKeyDown 会忽略 text —— 带字符的键（换行）必须再发一个带
      // text 的 char 事件才会真的把字符插进去，否则 Enter 在 textarea /
      // 原生 contenteditable 里不产生任何换行（"a\nb\nc" 静默变成 "abc"）。
      if (plan.charText) await inputCmd('Input.dispatchKeyEvent', { ...base, type: 'char' });
    }
    await inputCmd('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }

  // 解析某个 data-ai-id 属于哪个帧。**不能只认 axf- 前缀**：
  // DOM 抽取器会给同源 iframe 里的元素也写上普通的 data-ai-id（写在 iframe 自己的
  // document 上），这些 id 在顶层 document 里查不到 —— 实测 ComfyUI 的工具栏按钮
  // （节点库 / Zoom In / Fit View）就是这样，ui.act 一直报 "Target not found"。
  // 所以这里先看顶层，找不到再逐个帧找。返回 null 表示就在主帧里。
  async _owningFrameFor(view, aiId, tabId) {
    if (!aiId) return null;
    // `frame-N` 是合并门节点，页面里没有对应元素，别浪费一次顶层查询。
    if (/^axf-/.test(aiId) || /^frame-\d+$/.test(aiId)) return await this._owningFrame(view, aiId);
    try {
      const inTop = await this.evaluate(
        `!!${findRefExpr(JSON.stringify(aiId))}`,
        tabId
      );
      if (inTop) return null;
    } catch (e) { /* 顶层查询失败就继续找帧 */ }
    return await this._owningFrame(view, aiId);
  }

  // Locate the frame that owns a sub-frame handle (`axf-{frameSeq}-{idx}`).
  // Returns the WebFrameMain, or null when the handle lives in the main frame
  // (or is unlocatable) — callers fall back to the top-frame path.
  async _owningFrame(view, aiId) {
    const root = view.webContents.mainFrame;
    const frames = root && root.framesInSubtree ? root.framesInSubtree : [];
    // 树里暴露的 `frame-N` 是合并出来的门节点（shared/tree_observation_ops.js#mergeFrameTrees 的
    // gate），它在页面里**没有对应元素**。此前这里只会按 [data-ai-id] 找，于是
    // `{frame_ref:"frame-1"}` 必然报 frame_not_found —— 树里写着 frame-1，用起来
    // 说不存在。序号口径与 _readOopifFrames 一致（见 shared/frame_probe.pickSubframe）。
    const subs = frames.filter((f) => f !== root);
    const gateFrame = frameProbe.pickSubframe(subs, aiId);
    if (gateFrame || frameProbe.gateFrameIndex(aiId) != null) return gateFrame;
    for (const frame of frames) {
      if (frame === root) continue;
      try {
        const has = await frame.executeJavaScript(
          `!!${findRefExpr(JSON.stringify(aiId))}`
        );
        if (has) return frame;
      } catch (e) { /* skip */ }
    }
    return null;
  }

  // OOPIF 坐标换算：子帧 getBoundingClientRect 是本帧 CSS 像素；
  // 沿 WebFrameMain.parent 链逐层加上 owner iframe 的位置并应用 CSS scale，
  // 最终得到主 frame 视口坐标，供宿主 WebContents 的 CDP Input 使用。
  //
  // 定位 owner `<iframe>` 的**第一判据是身份，不是 URL**：`parent.frames` 里
  // 这一帧的序号，对应父文档 `window.frames[序号]` 那个 WindowProxy；和
  // `iframe.contentWindow` 做恒等比较（跨源也允许，同源策略只限制属性读取）。
  // 实测（2026-12-06）两种"按 URL 猜必然猜错"的常见形态：
  //   · srcdoc：iframe 元素的 `src` 是**空串**，没有 URL 可匹配；
  //   · src=/redir.html 但文档实际落在 /inner.html（302 或 SPA replace）：
  //     属性 URL 与真实 URL 必然不一致。
  // 这两种情况下旧逻辑找不到 owner，只能拒绝点击（能力回退）。身份匹配没有
  // 歧义，也顺带解决"同一个 src 的多个 iframe 谁是谁"。
  // name / URL 只作兜底：万一 window.frames 的序号与 WebFrameMain 的顺序不一致。
  async _hostIframe(frame) {
    try {
      // 在 WebFrameMain.parent 所属文档中找承载 frame 的 iframe。
      // 不要回到顶层 document：嵌套 OOPIF 的 owner 位于直接父帧，而且跨源
      // iframe 元素本身仍可由它的父文档读取（同源策略只限制子文档内容）。
      const parent = frame && frame.parent;
      if (!parent) return null;
      const child = await frame.executeJavaScript(
        '({ name: String(window.name||""), url: String(location.href||"") })'
      );
      const frameName = String((frame && frame.name) || (child && child.name) || '');
      const frameUrl = String((child && child.url) || (frame && frame.url) || '');
      // 这一帧在父文档里的子帧序号（身份判据的入参）。
      let childIndex = -1;
      try {
        const siblings = (parent && Array.isArray(parent.frames)) ? parent.frames : [];
        for (let i = 0; i < siblings.length; i += 1) {
          if (siblings[i] === frame) { childIndex = i; break; }
        }
      } catch (_) { childIndex = -1; }
      return await parent.executeJavaScript(
        `(function(frameName,frameUrl,childIndex){
           var frames=Array.prototype.slice.call(document.querySelectorAll('iframe'));
           var identity=null;
           if(childIndex>=0){
             try { identity=(window.frames&&window.frames[childIndex])||null; } catch(e) { identity=null; }
           }
           var best=null,bestScore=-1;
           frames.forEach(function(f){
             var r=f.getBoundingClientRect();
             if(r.width<4||r.height<4)return;
             var score=0;
             if(identity){
               try { if(f.contentWindow===identity) score=3; } catch(e) {}
             }
             if(score<3){
               if(frameName && f.name===frameName) score=Math.max(score,2);
               if(frameUrl && f.src){
                 try {
                   var a=new URL(f.src,document.baseURI), b=new URL(frameUrl);
                   if(a.origin===b.origin && a.pathname===b.pathname) score=Math.max(score,1);
                 } catch(e) {}
               }
             }
             if(score<=bestScore || score===0)return;
             var sx=r.width/Math.max(1,f.offsetWidth||r.width);
             var sy=r.height/Math.max(1,f.offsetHeight||r.height);
             best={
               x:r.left+(f.clientLeft||0)*sx,
               y:r.top+(f.clientTop||0)*sy,
               scaleX:sx,
               scaleY:sy,
               score:score
             };
             bestScore=score;
           });
           return best;
         })(${JSON.stringify(frameName)},${JSON.stringify(frameUrl)},${childIndex})`
      );
    } catch (e) { return null; }
  }

  // 将子帧内的 CSS 像素坐标逐层换算到主 frame 视口。
  // 只要中间任一 owner 无法唯一定位，就停止点击；绝不猜一个顶层坐标。
  async _framePointToRoot(view, frame, point) {
    const root = view && view.webContents && view.webContents.mainFrame;
    if (!root || !frame || !point) return null;
    let current = frame;
    let x = Number(point.x);
    let y = Number(point.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const visited = new Set();
    while (current && current !== root && visited.size < 32 && !visited.has(current)) {
      visited.add(current);
      const host = await this._hostIframe(current);
      if (!host) return null;
      x = host.x + x * (host.scaleX || 1);
      y = host.y + y * (host.scaleY || 1);
      current = current.parent;
    }
    if (current !== root) return null;
    return { x: Math.round(x), y: Math.round(y) };
  }

  // 受信鼠标事件：先把元素滚入视口（屏外元素直接 dispatchMouseEvent 时坐标落在
  // 视口外，事件命中 body/空白处——探针证实点击不聚焦却误报成功），再按滚动后的
  // 中心点发 mousemove → mousePressed/mouseReleased（click）或仅 move（hover）。
  // OOPIF 目标：定位在所属 frame 内执行，坐标 + frame 偏移换算到顶层视口。
  async _cdpPointerTarget(view, action, aiId, tabId, targetExpr = null, explicitPoint = null) {
    const isClick = action === 'click';
    const unavailable = (reason) => isClick
      ? { status: 'unavailable_before_dispatch', reason }
      : null;
    const partial = (reason, hitTest = null) => isClick
      ? { status: 'partial_or_unknown', reason, ...(hitTest ? { hit_test: hitTest } : {}) }
      : null;
    const tid = tabId !== undefined ? tabId : this.activeTab;

    // Pin one WebContents/debugger pair for the whole operation. Never re-read
    // view.webContents to choose an input recipient after asynchronous probes.
    const wc = view && view.webContents;
    const dbg = wc && wc.debugger;
    const isCurrentView = () => {
      try {
        const current = this._getView(tid);
        return current === view
          && current.webContents === wc
          && this._wcState(wc) === 'alive';
      } catch (_) {
        return false;
      }
    };
    if (!dbg || !this._canCdp(view)) {
      return unavailable('cdp debugger is not attached');
    }
    if (!isCurrentView()) return unavailable('view identity changed before target resolution');

    let owning;
    try {
      owning = await this._owningFrameFor(view, aiId, tid);
    } catch (e) {
      return unavailable('frame lookup failed: ' + String((e && e.message) || e));
    }
    if (!isCurrentView()) return unavailable('view identity changed during frame lookup');

    const inFrame = !!owning;
    if (explicitPoint && inFrame) {
      return unavailable('explicit click.at uses root viewport CSS pixels; child/OOPIF targets require their own frame-coordinate resolver');
    }
    if (inFrame && isClick) {
      try { this._focusWindow(view); } catch (e) {}
    }

    // A caller may supply a target expression for a uniquely URL-resolved
    // anchor. It is evaluated again immediately before dispatch, not trusted
    // as a stale Element handle returned by an earlier page evaluation.
    const resolveTarget = targetExpr || findRefExpr(JSON.stringify(aiId));
    const centerExpr = '(function(){var el=' + resolveTarget + ';if(!el)return null;' +
      'el.scrollIntoView({block:"center",inline:"center",behavior:"instant"});' +
      'var r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()';

    let center;
    if (explicitPoint) {
      const x = Number(explicitPoint.x), y = Number(explicitPoint.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return unavailable('click.at requires finite viewport CSS x/y');
      }
      center = { x, y };
      try {
        const dims = await this.evaluate('({w:window.innerWidth,h:window.innerHeight})', tid);
        if (!dims || x < 0 || y < 0 || x > dims.w || y > dims.h) {
          return unavailable('click.at is outside the root viewport CSS bounds');
        }
      } catch (e) {
        return unavailable('click.at viewport bounds unavailable: ' + String((e && e.message) || e));
      }
    } else {
      try {
        center = inFrame
          ? await owning.executeJavaScript(centerExpr)
          : await this.evaluate(centerExpr, tid);
      } catch (e) {
        return unavailable('target coordinates unavailable: ' + String((e && e.message) || e));
      }
    }
    if (!isCurrentView()) return unavailable('view identity changed during target resolution');
    if (!center) {
      return isClick
        ? { status: 'target_missing', reason: 'target ref or resolved link no longer exists' }
        : null;
    }

    let vp;
    try {
      vp = inFrame ? await this._framePointToRoot(view, owning, center) : center;
    } catch (e) {
      return unavailable('frame coordinate conversion failed: ' + String((e && e.message) || e));
    }
    if (!isCurrentView()) return unavailable('view identity changed during coordinate conversion');
    if (!vp) return unavailable('target coordinates cannot be mapped to the root viewport');

    try {
      this._focusWindow(view);
    } catch (e) {}

    let hitProbeJs = null;
    if (isClick) {
      let hitTest;
      try {
        hitProbeJs = hitTestResultExpr(resolveTarget, String(center.x), String(center.y));
        hitTest = inFrame
          ? await owning.executeJavaScript(hitProbeJs)
          : await this.evaluate(hitProbeJs, tid);
      } catch (e) {
        return unavailable('pre-dispatch hit test failed: ' + String((e && e.message) || e));
      }
      if (!isCurrentView()) return unavailable('view identity changed during hit test');
      if (!hitTest || hitTest.status !== 'reachable') {
        if (hitTest && hitTest.status === 'target_missing') {
          return { status: 'target_missing', reason: 'target disappeared during hit test', hit_test: hitTest };
        }
        return {
          status: 'blocked',
          reason: hitTest && hitTest.status === 'occluded' ? 'hit_test_miss_or_occluded' : 'hit_test_unknown',
          hit_test: hitTest || { status: 'unknown', point: center, target: null, hit: null },
        };
      }
    }

    // The target and coordinate evidence are now bound to the captured view.
    // If it changed during a prior await, fail before emitting any input.
    if (!isCurrentView()) return unavailable('view identity changed immediately before input');

    const send = (method, params) => dbg.sendCommand(method, params);
    try {
      // Once the first event is attempted, even a rejected acknowledgement is
      // ambiguous: Chromium may already have delivered it. Never repeat it.
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: vp.x, y: vp.y });
      if (!isCurrentView()) return partial('view identity changed during mouse move');

      if (isClick) {
        // mouseMoved can itself run page code (hover menus, overlays, layout
        // changes). Revalidate at the cursor before pressing; otherwise a layer
        // shown by hover could receive the click while the old target was tested.
        let postMoveHit;
        try {
          postMoveHit = inFrame
            ? await owning.executeJavaScript(hitProbeJs)
            : await this.evaluate(hitProbeJs, tid);
        } catch (e) {
          return partial('post-move hit test failed: ' + String((e && e.message) || e), { status: 'unknown', point: center, target: null, hit: null });
        }
        if (!isCurrentView()) return partial('view identity changed during post-move hit test', postMoveHit || { status: 'unknown', point: center, target: null, hit: null });
        if (!postMoveHit || postMoveHit.status !== 'reachable') {
          return partial('target no longer owns the pointer after pointer move; mousePressed was not sent', postMoveHit || { status: 'unknown', point: center, target: null, hit: null });
        }

        await send('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: vp.x, y: vp.y,
          button: 'left', buttons: 1, clickCount: 1,
        });
        if (!isCurrentView()) return partial('view identity changed during mouse press');

        await send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: vp.x, y: vp.y,
          button: 'left', buttons: 0, clickCount: 1,
        });
        if (!isCurrentView()) return partial('view identity changed during mouse release');
      }
    } catch (e) {
      return partial('CDP input acknowledgement failed: ' + String((e && e.message) || e));
    }

    return isClick
      ? { status: 'dispatched', clicked_via: 'cdp-click' }
      : 'cdp-hover';
  }

  // 受信滚轮（ui.act {action:'wheel'}）。
  //
  // 为什么需要：`ui.scroll` 只是 `window.scrollBy`，对**画布类应用完全无效** ——
  // 无限画布/地图/图表靠 wheel 事件缩放与平移，而不是文档滚动。实测在 rhtv 画布上
  // ui.scroll 一点用都没有，agent 因此既看不见全图、也缩不进去。
  //   params.dy < 0 → 向上滚 / 缩小；> 0 → 向下滚 / 放大（配合 hold:['Control']）
  //   params.dx     横向滚动
  //   params.at     显式落点坐标；否则落在 target 元素中心（先滚入视口），再否则视口中心
  //   params.keys   修饰键（画布缩放通常要 Control）
  async _cdpWheel(view, aiId, params, tabId) {
    if (!this._canCdp(view)) return null;
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const run = async (body) => {
      const fn = `(function(){${body}})()`;
      return owning ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    try {
      this._focusWindow(view);
    } catch (e) {}

    const dims = await run('return {w:window.innerWidth,h:window.innerHeight};');
    let at = null;
    if (params.at && Number.isFinite(Number(params.at.x))) {
      at = { x: Math.round(Number(params.at.x)), y: Math.round(Number(params.at.y)) };
    } else if (aiId) {
      // 穿透 shadow：目标在 Web Component 里时 document.querySelector 够不着，
      // 落点会静默退化成视口中心 —— 滚轮打到完全无关的地方，还报成功。
      const c = await run(
        `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return null;` +
        `el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});` +
        `var r=el.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};`
      );
      if (c) at = c;
    }
    if (!at) at = { x: Math.round(dims.w / 2), y: Math.round(dims.h / 2) };
    if (at.x < 0 || at.y < 0 || at.x > dims.w || at.y > dims.h) {
      return { success: false, error: `wheel: point (${at.x},${at.y}) is outside the viewport (${dims.w}x${dims.h})`, at };
    }

    const dx = Number(params.dx) || 0;
    const dy = Number(params.dy) || 0;
    if (!dx && !dy) {
      return { success: false, error: 'wheel: need dx or dy (e.g. dy:-600 zooms/pans up; add hold:["Control"] for canvas zoom)' };
    }
    const mod = modifierMask(params.hold || params.keys);
    const steps = Math.min(20, Math.max(1, Number(params.steps) || 1));
    const dbg = view.webContents.debugger;
    for (let i = 0; i < steps; i++) {
      await dbg.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: at.x,
        y: at.y,
        deltaX: Math.round(dx / steps),
        deltaY: Math.round(dy / steps),
        modifiers: mod,
      });
      if (steps > 1) await new Promise((r) => setTimeout(r, 30));
    }
    return { success: true, wheeled_via: 'cdp-wheel', at, delta: { x: dx, y: dy }, modifiers: mod, steps };
  }

  // 连续画笔输入（ui.act {action:'stroke'}）。与 drag 严格分开：这里不做吸附、
  // 端点抖动、整数取整或重新插值曲线；只校验目标 Canvas，并按原序派发轨迹。
  async _cdpStroke(view, aiId, params, tabId) {
    if (!this._canCdp(view)) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke requires an attached CDP debugger' };
    }
    const normalized = strokeGeometry.normalizeStrokePoints(params.points);
    if (!normalized.ok) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: normalized.error };
    }
    const dense = strokeGeometry.densifyPolyline(normalized.points, 2);
    if (!dense.ok) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: dense.error };
    }
    const points = dense.points;
    const totalLength = dense.length;
    if (!(totalLength > 0)) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke path length must be greater than zero' };
    }
    const duration = params.duration_ms === undefined
      ? Math.min(5000, Math.max(160, Math.round(totalLength * 1.2)))
      : Number(params.duration_ms);
    if (!Number.isInteger(duration) || duration < 0 || duration > 10000) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke duration_ms must be an integer from 0 to 10000' };
    }

    const wc = view.webContents;
    const dbg = wc && wc.debugger;
    if (!dbg || !this._canCdp(view)) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke debugger is unavailable' };
    }
    const assertCurrent = () => {
      const current = this._getView(tabId);
      if (current !== view || view.webContents !== wc || wc.debugger !== dbg || !this._canCdp(view)) {
        throw new Error('stroke interrupted: tab or debugger identity changed');
      }
    };

    let geometry;
    try {
      const pointsJson = JSON.stringify(points);
      const idJson = JSON.stringify(String(aiId));
      const js = `(function(){
        var el=${findRefExpr(idJson)};
        if(!el||el.tagName!=='CANVAS'||!el.isConnected||el.ownerDocument!==document)
          return {ok:false,error:'stroke target must be a connected top-frame HTMLCanvasElement'};
        var r=el.getBoundingClientRect(),s=getComputedStyle(el);
        if(!(r.width>0&&r.height>0)||s.display==='none'||s.visibility==='hidden'||s.pointerEvents==='none'||Number(s.opacity)===0)
          return {ok:false,error:'stroke target canvas is not visibly hit-testable'};
        var quad=null,fallbackStyles=null;
        try {
          var qs=typeof el.getBoxQuads==='function'?el.getBoxQuads({box:'content'}):null;
          if(qs&&qs[0]){var q=qs[0];quad=[[q.p1.x,q.p1.y],[q.p2.x,q.p2.y],[q.p3.x,q.p3.y],[q.p4.x,q.p4.y]];}
        } catch(_){}
        if(!quad){
          var styleSnapshot=function(v){return {
            transform:v.transform||'none',translate:v.translate,rotate:v.rotate,scale:v.scale,
            perspective:v.perspective,offsetPath:v.offsetPath,zoom:v.zoom,
            borderLeftWidth:v.borderLeftWidth,borderRightWidth:v.borderRightWidth,
            borderTopWidth:v.borderTopWidth,borderBottomWidth:v.borderBottomWidth,
            paddingLeft:v.paddingLeft,paddingRight:v.paddingRight,
            paddingTop:v.paddingTop,paddingBottom:v.paddingBottom
          };};
          var ancestors=[];
          for(var a=el.parentElement;a;a=a.parentElement){
            ancestors.push(styleSnapshot(getComputedStyle(a)));
            if(ancestors.length>128)break;
          }
          fallbackStyles={target:styleSnapshot(s),ancestors:ancestors};
          quad=[[r.left,r.top],[r.right,r.top],[r.right,r.bottom],[r.left,r.bottom]];
        }
        var ps=${pointsJson},misses=[];
        for(var i=0;i<ps.length;i++){
          var h=document.elementFromPoint(ps[i][0],ps[i][1]);
          if(h!==el){misses.push(i);if(misses.length>=16)break;}
        }
        return {ok:true,rect:{x:r.x,y:r.y,width:r.width,height:r.height},quad:quad,fallbackStyles:fallbackStyles,misses:misses,dpr:Number(window.devicePixelRatio)||1};
      })()`;
      geometry = await this.evaluate(js, tabId);
      if (!geometry || geometry.ok !== true) {
        return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: (geometry && geometry.error) || 'stroke canvas geometry could not be verified' };
      }
      if (geometry.fallbackStyles && !strokeGeometry.canUseRectFallback(geometry.fallbackStyles)) {
        return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'Canvas transforms prevent an exact rectangle fallback; refusing approximate stroke coordinates' };
      }
      if (geometry.misses && geometry.misses.length) {
        return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: 'stroke path does not hit the requested canvas at every point', hit_misses: geometry.misses };
      }
      const quad = geometry.quad;
      for (let i = 0; i < points.length; i++) {
        if (!strokeGeometry.pointInQuad(points[i], quad)) {
          return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: `stroke point ${i} is outside the canvas content quad` };
        }
      }
      assertCurrent();
    } catch (e) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: String((e && e.message) || e).slice(0, 240) };
    }

    // CDP mouse input produces precise PointerEvents, but Chromium rounds the
    // compatibility MouseEvents to integer CSS pixels. Legacy canvas engines
    // (including Fabric's mouse path) consume those MouseEvents, so bridge the
    // immediately preceding trusted PointerEvent coordinates into its paired
    // MouseEvent while this one stroke is in flight.
    const adapterKey = '__aiBrowserStrokeCoordinateAdapter_v1';
    const adapterKeyJson = JSON.stringify(adapterKey);
    const adapterIdJson = JSON.stringify(String(aiId));
    const adapterInstallJs = `(function(){
      var el=${findRefExpr(adapterIdJson)};
      if(!el||el.tagName!=='CANVAS'||!el.isConnected)return {ok:false,error:'stroke coordinate adapter target is unavailable'};
      if(typeof PointerEvent!=='function')return {ok:false,error:'subpixel stroke requires browser PointerEvent support'};
      var eventRoot=el.getRootNode();
      if(!eventRoot||typeof eventRoot.addEventListener!=='function')return {ok:false,error:'stroke canvas has no observable event root'};
      var key=${adapterKeyJson};
      if(el[key]||window[key])return {ok:false,error:'another stroke coordinate adapter is already active in this tab'};
      var pending=null,active=false,pointerEvents=0,mouseEventsSeen=0,mouseEventsPatched=0,patchFailures=0;
      var fields=['clientX','clientY','pageX','pageY','screenX','screenY','offsetX','offsetY','movementX','movementY','x','y','layerX','layerY'];
      var paired={pointerdown:'mousedown',pointermove:'mousemove',pointerup:'mouseup'};
      function onPointer(e){
        if(e.target!==el)return;
        if(e.type==='pointerdown')active=true;
        if(!active)return;
        var values={};
        for(var i=0;i<fields.length;i++)values[fields[i]]=e[fields[i]];
        pending={type:e.type,target:e.target,values:values};
        pointerEvents++;
      }
      function onMouse(e){
        if(!active||e.target!==el)return;
        mouseEventsSeen++;
        if(!pending||pending.target!==e.target||paired[pending.type]!==e.type)return;
        var complete=true;
        for(var i=0;i<fields.length;i++){
          var name=fields[i];
          try{Object.defineProperty(e,name,{configurable:true,value:pending.values[name]});}
          catch(_){complete=false;patchFailures++;}
        }
        if(complete)mouseEventsPatched++;
        pending=null;
        if(e.type==='mouseup')active=false;
      }
      var pointerTypes=['pointerdown','pointermove','pointerup'];
      var mouseTypes=['mousedown','mousemove','mouseup'];
      for(var i=0;i<pointerTypes.length;i++)eventRoot.addEventListener(pointerTypes[i],onPointer,true);
      for(var i=0;i<mouseTypes.length;i++)eventRoot.addEventListener(mouseTypes[i],onMouse,true);
      var adapter={dispose:function(){
        for(var i=0;i<pointerTypes.length;i++)eventRoot.removeEventListener(pointerTypes[i],onPointer,true);
        for(var i=0;i<mouseTypes.length;i++)eventRoot.removeEventListener(mouseTypes[i],onMouse,true);
        pending=null;active=false;
        return {pointer_events:pointerEvents,mouse_events_seen:mouseEventsSeen,mouse_events_patched:mouseEventsPatched,patch_failures:patchFailures};
      }};
      el[key]=adapter;
      window[key]=adapter;
      return {ok:el[key]===adapter&&window[key]===adapter};
    })()`;
    const adapterDisposeJs = `(function(){
      var el=${findRefExpr(adapterIdJson)},key=${adapterKeyJson},adapter=window[key]||(el&&el[key]);
      if(!adapter)return {adapter_missing:true,target_connected:!!(el&&el.isConnected)};
      var stats=adapter.dispose();
      try{if(window[key]===adapter)delete window[key];}catch(_){}
      try{if(el&&el[key]===adapter)delete el[key];}catch(_){}
      return {found:true,stats:stats};
    })()`;
    let adapterInstalled = false;
    const disposeAdapter = async () => {
      if (!adapterInstalled) return null;
      adapterInstalled = false;
      try {
        const result = await withDeadline(this.evaluate(adapterDisposeJs, tabId), 1000, 'stroke coordinate adapter cleanup');
        return result && result.found === true ? result.stats : result;
      } catch (e) {
        return { cleanup_error: String((e && e.message) || e).slice(0, 120) };
      }
    };
    try {
      const installed = await this.evaluate(adapterInstallJs, tabId);
      if (!installed || installed.ok !== true) {
        return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: (installed && installed.error) || 'could not install subpixel stroke coordinate adapter' };
      }
      adapterInstalled = true;
    } catch (e) {
      return { success: false, stroke_outcome: 'unavailable_before_dispatch', error: String((e && e.message) || e).slice(0, 200) };
    }

    try { this._focusWindow(view); } catch (_) {}
    let pressAttempted = false;
    let released = false;
    let last = points[0];
    const send = async (type, point, down) => {
      assertCurrent();
      const p = { type, x: point[0], y: point[1], pointerType: 'mouse' };
      if (type === 'mouseMoved') {
        p.button = down ? 'left' : 'none';
        p.buttons = down ? 1 : 0;
      } else {
        p.button = 'left';
        p.buttons = down ? 1 : 0;
        p.clickCount = 1;
      }
      await withDeadline(dbg.sendCommand('Input.dispatchMouseEvent', p), 5000, 'stroke input');
    };
    const waitUntil = async (due) => {
      const remaining = due - Date.now();
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    };
    let startedAt = 0;
    try {
      await send('mouseMoved', points[0], false);
      pressAttempted = true;
      await send('mousePressed', points[0], true);
      startedAt = Date.now();
      let walked = 0;
      for (let i = 1; i < points.length; i++) {
        const previous = points[i - 1];
        const point = points[i];
        walked += Math.hypot(point[0] - previous[0], point[1] - previous[1]);
        if (duration > 0) await waitUntil(startedAt + Math.round(duration * walked / totalLength));
        await send('mouseMoved', point, true);
        last = point;
      }
      if (duration > 0) await waitUntil(startedAt + duration);
      await send('mouseReleased', points[points.length - 1], false);
      released = true;
      const elapsed = Date.now() - startedAt;
      const adapterStats = await disposeAdapter();
      const expectedPointerEvents = points.length + 1;
      const pointerSequenceComplete = !!adapterStats && adapterStats.pointer_events === expectedPointerEvents;
      const mouseSequenceComplete = !!adapterStats && (
        adapterStats.mouse_events_seen === 0
        || (adapterStats.mouse_events_seen === expectedPointerEvents
          && adapterStats.mouse_events_patched === expectedPointerEvents
          && adapterStats.patch_failures === 0)
      );
      if (!pointerSequenceComplete || !mouseSequenceComplete) {
        return {
          success: false,
          stroke_outcome: 'partial_or_unknown',
          error: !pointerSequenceComplete
            ? 'stroke was dispatched, but the complete precise pointer sequence was not observed; verify the canvas before retrying'
            : 'legacy mouse coordinates were not fully restored from the precise pointer sequence; verify the canvas before retrying',
          released,
          pointer_events_observed: adapterStats && adapterStats.pointer_events,
          legacy_mouse_events_seen: adapterStats && adapterStats.mouse_events_seen,
          legacy_mouse_events_patched: adapterStats && adapterStats.mouse_events_patched,
          coordinate_patch_failures: adapterStats && adapterStats.patch_failures,
          adapter_debug: adapterStats === null ? 'null' : (adapterStats === undefined ? 'undefined' : adapterStats),
          ...(adapterStats && adapterStats.cleanup_error ? { adapter_cleanup_error: adapterStats.cleanup_error } : {}),
        };
      }
      return {
        success: true,
        stroke_outcome: 'dispatched',
        stroked_via: 'cdp-stroke',
        coordinate_space: 'viewport_css_px',
        coordinate_precision: 'subpixel',
        input_pointer: 'mouse',
        input_points: normalized.points.length,
        dispatched_points: points.length,
        event_count: points.length + 2,
        pointer_events_observed: adapterStats.pointer_events,
        legacy_mouse_events_patched: adapterStats.mouse_events_patched,
        coordinate_patch_failures: adapterStats.patch_failures,
        duration_ms: duration,
        elapsed_ms: elapsed,
        device_pixel_ratio: geometry.dpr,
      };
    } catch (e) {
      let releaseError = null;
      if (pressAttempted && !released) {
        try {
          if (this._getView(tabId) === view && view.webContents === wc && wc.debugger === dbg && this._canCdp(view)) {
            await withDeadline(dbg.sendCommand('Input.dispatchMouseEvent', {
              type: 'mouseReleased', x: last[0], y: last[1], button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse',
            }), 1000, 'stroke release');
            released = true;
          }
        } catch (releaseFailure) {
          releaseError = String((releaseFailure && releaseFailure.message) || releaseFailure).slice(0, 120);
        }
      }
      const adapterStats = await disposeAdapter();
      const uncertain = pressAttempted;
      return {
        success: false,
        stroke_outcome: uncertain ? 'partial_or_unknown' : 'unavailable_before_dispatch',
        error: uncertain
          ? `stroke may have partially applied; verify the canvas before retrying: ${String((e && e.message) || e).slice(0, 160)}`
          : String((e && e.message) || e).slice(0, 200),
        released,
        ...(adapterStats ? {
          pointer_events_observed: adapterStats.pointer_events,
          legacy_mouse_events_patched: adapterStats.mouse_events_patched,
        } : {}),
        ...(adapterStats && adapterStats.cleanup_error ? { adapter_cleanup_error: adapterStats.cleanup_error } : {}),
        ...(releaseError ? { release_error: releaseError } : {}),
      };
    }
  }

  // 受信拖拽（ui.act {action:'drag'}）—— 画布/看板/滑块/排序/框选这类交互的
  // 唯一通路。实测：合成 PointerEvent 拖不动采用 Pointer Capture 的应用
  // （React Flow 的画布节点，moved 恒为 0,0），因为 setPointerCapture 要求
  // 真实指针；合成 KeyboardEvent/MouseEvent 同理不被信任。所以拖拽**必须**
  // 走 CDP 的 Input.dispatchMouseEvent 序列，不是"有更好"。
  //
  // 端点解析：
  //   target                    起点元素（data-ai-id）
  //   params.from / params.to   {x,y} 视口绝对坐标（给了就优先，用于空白处起拖/落点）
  //   params.to_target          终点元素（data-ai-id）
  //   params.dx / params.dy     相对起点的位移（移动节点最常用）
  //   params.from_anchor/to_anchor  'center'(默认)|'left'|'right'|'top'|'bottom'
  //     方位锚点会优先落在元素内部的**连接点**（类名含 handle/port/anchor/
  //     connector 的小元素）上 —— 这正是"从 A 的右侧连到 B 的左侧"的自然表达，
  //     不需要 agent 知道连接点的 DOM 类名或 data-ai-id（它们通常没有）。
  //   params.steps / params.duration_ms  中间 mouseMoved 步数与总时长
  //   params.keys               拖拽期间按住的修饰键（如 ['Shift'] 轴向锁定）
  async _cdpDrag(view, aiId, params, tabId) {
    if (!this._canCdp(view)) return null;
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const run = async (body) => {
      const fn = `(function(){${body}})()`;
      return owning ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    try {
      this._focusWindow(view);
    } catch (e) {}

    const anchorOf = (a) => {
      const s = String(a || 'center').toLowerCase();
      return ['center', 'left', 'right', 'top', 'bottom'].indexOf(s) >= 0 ? s : 'center';
    };
    // 元素内的锚点解析（页内执行）。
    //   center  → 元素的几何中心，**不吸附**任何内部元素。这是"移动/平移"的语义，
    //             若吸附到连接点，在 React Flow 这类库里会变成"从连接点拉线"，
    //             与调用方的意图相反。
    //   四周    → 优先该方位的**连接点**（handle/port/connector 类的小元素），
    //             没有则退化为该边的中点。这是"连线"的语义。
    // 连接点识别用 classList 逐 token 词边界匹配 —— 上一版用
    // `[class*="anchor"]` 会把 `is-node-anchored` 这类无关类名当成连接点
    // （实测抢到了"标签"按钮），拖拽起点完全错位。
    // 传 aiId 而不是选择器：目标可能在 shadow 里，`document.querySelector` 够不着，
    // 报出来是 "drag: start element not found"，读起来像元素不存在。定位统一走
    // findRefExpr（穿透影子根），与点击路径口径一致。
    const pointFor = async (aiId, anchor, offset) => {
      const body =
        `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return null;` +
        `var r=el.getBoundingClientRect();var side=${JSON.stringify(anchor)};` +
        `var cx=r.x+r.width/2,cy=r.y+r.height/2;` +
        `function isHandle(h){var cl=h.classList;for(var i=0;i<cl.length;i++){var t=cl[i];` +
        `if(/(^|[-_])handle([-_]|$)/.test(t)||/(^|[-_])port([-_]|$)/.test(t)||` +
        `/(^|[-_])connector([-_]|$)/.test(t)||/(^|[-_])anchor([-_]|$)/.test(t))return true;}return false;}` +
        `if(side==='center')return {x:cx,y:cy,via:'center'};` +
        `var M=12;` + // 连接点通常骑在边框上（一半在内一半在外），给一点容差
        `var hs=el.querySelectorAll('[data-handlepos],[class]');` +
        `var best=null,bestScore=-1e9;` +
        `for(var i=0;i<hs.length;i++){var h=hs[i];` +
        `if(!h.hasAttribute('data-handlepos')&&!isHandle(h))continue;` +
        `var hr=h.getBoundingClientRect();if(hr.width<=0&&hr.height<=0)continue;` +
        `var hx=hr.x+hr.width/2,hy=hr.y+hr.height/2;` +
        // 连接点必须附着在元素**自身**范围内。不加这条，元素内部某个用绝对定位
        // 甩到很远的子孙会被当成"最右侧的连接点"（实测解析出的点离节点 300px，
        // 于是连线整条落空、还报 success）。
        `if(hx<r.left-M||hx>r.right+M||hy<r.top-M||hy>r.bottom+M)continue;` +
        `var sc;` +
        `if(side==='right')sc=(hx-cx);else if(side==='left')sc=(cx-hx);` +
        `else if(side==='bottom')sc=(hy-cy);else if(side==='top')sc=(cy-hy);` +
        `if(sc>bestScore){bestScore=sc;best={x:hx,y:hy,via:'handle',el:h};}}` +
        // 自证可命中：选中的"连接点"必须真的是指针落在那个坐标时会命中的元素。
        // 很多站点把连接点画成 `pointer-events:none` + `opacity:0` 的**装饰**
        // （实测 rhtv 的画布：handle 全是 pe:none / op:0），此时按下去命中的其实是
        // 节点本体 —— 却仍报 via:'handle'，把"按错了地方"伪装成"按在连接点上"。
        //
        // 判定必须是"命中即是连接点，或连接点的子孙"。**不能**接受
        // `hit.contains(handle)`：节点本体当然包含自己的连接点，那样会把这个
        // 失败情形原样放行（第一版就是这么写的，实测仍然报 handle）。
        // 命中探测同样要穿透 shadow（连接点在 Web Component 里时，不穿透就
        // 恒判"没命中"，于是永远回退到 via:'edge'，把"按在连接点上"降级成
        // "按在节点边沿"）。跨 shadow 后用含 shadow 的祖先判定。
        `if(best){var hit=${deepHitExpr('best.x', 'best.y')};` +
        `var ok=false,c=hit,g=0;` +
        `while(c&&g++<128){if(c===best.el){ok=true;break;}c=c.parentNode||c.host||null;}` +
        `if(!ok)best=null;}` +
        `if(best){delete best.el;return best;}` +
        `if(side==='right')return {x:r.right,y:r.y+r.height/2,via:'edge'};` +
        `if(side==='left')return {x:r.left,y:r.y+r.height/2,via:'edge'};` +
        `if(side==='bottom')return {x:r.x+r.width/2,y:r.bottom,via:'edge'};` +
        `return {x:r.x+r.width/2,y:r.y,via:'edge'};`;
      const p = await run(body);
      if (!p) return null;
      const ox = offset && Number.isFinite(Number(offset.x)) ? Number(offset.x) : 0;
      const oy = offset && Number.isFinite(Number(offset.y)) ? Number(offset.y) : 0;
      return { x: Math.round(p.x + ox), y: Math.round(p.y + oy), via: p.via };
    };

    // 起点/落点上"实际是哪个元素"——拖拽最容易悄悄打偏（坐标落到了浮层、
    // 遮挡层或相邻的另一个节点上），不报出来就又是一次"报成功但没做对"。
    // 同时向上找最近的 data-ai-id：如果它**不是**本次目标，说明抓错了节点
    // （实测踩过：两个节点视觉重叠时，拖 A 实际按在叠在上面的 B 的浮层上，
    // 事件照常派发、success 照常返回，但什么都没动）。
    //
    // 穿透 shadow + 含 shadow 的上溯，理由同上。原来那版用 e.closest('[data-ai-id]')：
    // closest 走到影子树顶就停，影子内部的元素永远得到 id:null，于是 `is_target`
    // 恒为 true —— "抓错节点"的检测被静默跳过，正是它存在的意义所在。
    const atPointJs = (p, selfId) =>
      `var info=${hitInfoExpr(String(p.x), String(p.y))};if(!info)return null;` +
      `return {el:info.el,id:info.id,` +
      `is_target:(info.id===null||info.id===${JSON.stringify(String(selfId))})};`;

    // 起点
    let from = null;
    if (params.from && Number.isFinite(Number(params.from.x))) {
      from = { x: Math.round(Number(params.from.x)), y: Math.round(Number(params.from.y)), via: 'explicit' };
    } else if (aiId) {
      from = await pointFor(aiId, anchorOf(params.from_anchor), params.from_offset);
    }
    if (!from) return { success: false, error: 'drag: start element not found: ' + aiId };

    // 终点：显式坐标 > to_target 元素 > dx/dy 相对位移
    // 绝对坐标同时接受 {to:{x,y}} 与扁平的 to_x/to_y —— MCP 的 schema 用扁平写法
    // （更好填），raw WS 习惯嵌套写法。两种都在**这里**归一，避免"某一层认识、
    // 另一层不认识"的隐性不一致（实测踩过：raw WS 传 to_x 被当成没给落点）。
    let to = null;
    const explicitTo =
      params.to && Number.isFinite(Number(params.to.x))
        ? params.to
        : (Number.isFinite(Number(params.to_x)) || Number.isFinite(Number(params.to_y)))
          ? { x: params.to_x, y: params.to_y }
          : null;
    if (explicitTo && Number.isFinite(Number(explicitTo.x)) && Number.isFinite(Number(explicitTo.y))) {
      to = { x: Math.round(Number(explicitTo.x)), y: Math.round(Number(explicitTo.y)), via: 'explicit' };
    } else if (params.to_target) {
      to = await pointFor(params.to_target, anchorOf(params.to_anchor), params.to_offset);
      if (!to) return { success: false, error: 'drag: to_target not found: ' + params.to_target };
    } else if (Number.isFinite(Number(params.dx)) || Number.isFinite(Number(params.dy))) {
      to = { x: Math.round(from.x + Number(params.dx || 0)), y: Math.round(from.y + Number(params.dy || 0)), via: 'delta' };
    }
    if (!to) return { success: false, error: 'drag: need one of params.to / to_target / dx,dy' };

    // 视口校验：视口外的点直接派发会落到别的元素上，必须明确报错而不是静默误报成功。
    const dims = await run('return {w:window.innerWidth,h:window.innerHeight};');
    const inVp = (p) => p && p.x >= 0 && p.y >= 0 && p.x <= dims.w && p.y <= dims.h;
    if (!inVp(from)) {
      return { success: false, error: `drag: start point (${from.x},${from.y}) is outside the viewport (${dims.w}x${dims.h})`, drag_from: from };
    }
    if (!inVp(to)) {
      return { success: false, error: `drag: end point (${to.x},${to.y}) is outside the viewport (${dims.w}x${dims.h})`, drag_from: from, drag_to: to };
    }

    // 修饰键 → CDP modifiers 位掩码
    const mod = modifierMask(params.hold || params.keys);

    const dbg = view.webContents.debugger;
    const send = (m, p) => dbg.sendCommand(m, p);
    // 按键：画布类应用常把平移绑在中键/右键拖上（左键留给框选），所以要能选按键。
    const btnParam = String(params.button || 'left').toLowerCase();
    const btn = btnParam === 'middle' ? 'middle' : btnParam === 'right' ? 'right' : 'left';
    const downButtons = btn === 'middle' ? 4 : btn === 'right' ? 2 : 1;
    const steps = Math.min(60, Math.max(2, Number(params.steps) || 14));
    const total = Math.min(5000, Math.max(60, Number(params.duration_ms) || 420));
    const per = Math.max(4, Math.round(total / steps));

    // 记录起点/落点上到底是哪个元素：命中遮挡层或**另一个节点**时，调用方能立刻
    // 看出这一拖是不是打偏了，而不是拿到一个笼统的 success 去猜。
    const fromAt = await run(atPointJs(from, aiId)).catch(() => null);
    const toAt = await run(atPointJs(to, aiId)).catch(() => null);
    // 起点抓到了别的节点 = 视觉重叠下的抓错目标。事件会照常派发、页面却纹丝不动，
    // 必须显式告诉调用方，否则调用方只会以为"拖拽不生效"。
    const startOffTarget = !!(fromAt && fromAt.id && fromAt.id !== aiId);

    // 同坐标先 move 一次：让页面进入 hover 态（部分实现只在 hover 后才可拖）。
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, modifiers: mod });
    await new Promise((r) => setTimeout(r, 30));
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: btn, buttons: downButtons, clickCount: 1, modifiers: mod });
    // 按下后必须在**同一点**再补一次 mouseMoved：拖拽实现普遍以"按下后的第一个
    // mousemove"为位移基准点，若直接进位移循环，这一步的偏移会被吃掉 —— 实测
    // 请求 (-180,150) 只走到 (-167,139)，恰好是 13/14，稳定复现。
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: btn, buttons: downButtons, modifiers: mod });
    await new Promise((r) => setTimeout(r, Math.max(20, per)));
    // 中间位移是拖拽的本质：没有它，mousePressed/mouseReleased 同坐标就只是"点击"。
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = Math.round(from.x + (to.x - from.x) * t);
      const y = Math.round(from.y + (to.y - from.y) * t);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: btn, buttons: downButtons, modifiers: mod });
      await new Promise((r) => setTimeout(r, per));
    }
    // 收尾再补一次终点位置并等一拍再释放：实测「最后一步 mouseMoved 会被紧跟着的
    // mouseReleased 吃掉」，位移会稳定少 1/steps（14 步时实测 -180,150 只走了
    // -167,139 = 13/14）。多补一次终点让落点精确。
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: to.x, y: to.y, button: btn, buttons: downButtons, modifiers: mod });
    await new Promise((r) => setTimeout(r, Math.max(30, per)));
    // 终点"停稳"：再补几个亚像素级的微动。高缩放的画布上连接点只有 1–3 像素，
    // 一次到点未必被框架的命中判定捕捉到（实测 8.3% 缩放的 React Flow 画布上
    // 连线时好时坏）；人手在目标上也会有这种细微停顿/抖动。
    const settle = Number(params.settle_moves) >= 0 ? Number(params.settle_moves) : 3;
    for (let k = 0; k < settle; k++) {
      const jx = to.x + (k % 2 === 0 ? 1 : -1);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: jx, y: to.y, button: btn, buttons: downButtons, modifiers: mod });
      await new Promise((r) => setTimeout(r, Math.max(12, Math.round(per / 3))));
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: to.x, y: to.y, button: btn, buttons: downButtons, modifiers: mod });
    await new Promise((r) => setTimeout(r, Math.max(20, Math.round(per / 2))));
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: btn, buttons: 0, clickCount: 1, modifiers: mod });
    return {
      success: true,
      dragged_via: 'cdp-drag',
      button: btn,
      target: aiId,
      drag_from: from,
      drag_to: to,
      from_at: fromAt && fromAt.el,
      from_at_id: fromAt && fromAt.id,
      to_at: toAt && toAt.el,
      to_at_id: toAt && toAt.id,
      start_hit_target: !startOffTarget,
      steps,
      // 抓在了别的元素上：这一拖很可能什么也没动。明确警告而不是让调用方
      // 从"什么都没发生"里自己猜原因。
      warning: startOffTarget
        ? `drag started on a different element (${fromAt.id}) than the target (${aiId}) — often caused by visual overlap; pass from_offset to aim at another point of the element`
        : undefined,
    };
  }

  // 受信按键（ui.act {action:'press'}）——删除节点/撤销重做/取消选中/方向键微调
  // 这类应用快捷键的唯一通路。target 可选：给了就先在页内聚焦它，否则按键发给
  // 当前焦点（多数画布应用的快捷键挂在 document/window 上，先点一下画布即可）。
  async _cdpPress(view, aiId, params, tabId) {
    if (!this._canCdp(view)) return null;
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const run = async (body) => {
      const fn = `(function(){${body}})()`;
      return owning ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    try {
      this._focusWindow(view);
    } catch (e) {}
    if (aiId) {
      // 穿透 shadow：目标在 Web Component 里时 querySelector 拿不到 el，
      // focus 这一步被静默跳过 —— 按键发给"当前焦点"（多半是 body），
      // 现象是快捷键完全没生效，但回执照常 success。
      await run(`var el=${findRefExpr(JSON.stringify(String(aiId)))};if(el&&el.focus)el.focus();return true;`);
    }
    const list = Array.isArray(params.keys) && params.keys.length
      ? params.keys
      : [params.key !== undefined ? params.key : 'Enter'];
    const dbg = view.webContents.debugger;
    const send = (m, p) => dbg.sendCommand(m, p);
    const done = [];
    for (const name of list) {
      const spec = keySpec(name, params.modifiers);
      if (!spec) return { success: false, error: 'press: unsupported key: ' + String(name), pressed: done };
      await this._cdpKey(send, spec, { activate: true });
      done.push(spec.key);
      await new Promise((r) => setTimeout(r, Math.max(20, Number(params.interval_ms) || 60)));
    }
    return { success: true, pressed_via: 'cdp-key', pressed: done };
  }

  // 富文本粘贴（ui.act {action:'paste'}）—— 把带格式内容（HTML）送进编辑器的
  // 唯一可靠通路。
  //
  // 为什么需要这个动作而不是让调用方自己合成事件：
  //   1) setContent/type 走 CDP 受信键盘，只能送**纯文本** —— 标题层级、代码块、
  //      加粗、列表全丢失。B站图文那篇只能发纯文本版，就是这个原因。
  //   2) 在 OOPIF 子帧里（B站 read-editor），ui.evaluate 到不了那个执行上下文，
  //      调用方连"自己搓一个 paste 事件"都做不到 —— 这是最疼的一条。
  //   3) 粘贴是编辑器的**一等公民路径**：Draft.js 的 DraftPasteProcessor、
  //      ProseMirror 的 transformPastedHTML、Quill 的 clipboard 模块都会把
  //      text/html 转成各自的内部文档模型。合成一个带 clipboardData 的
  //      ClipboardEvent('paste') 正是触发这条路径的正规方式，与真人粘贴等效。
  //
  // 参数契约：params.html（优先）或 params.text。两者都空 → 明确报错，
  // 不静默成功（同 cdp-input-empty-text 的教训）。
  async _pasteViaCdp(view, aiId, params, tabId) {
    if (!this._canCdp(view)) return null;
    const html = typeof params.html === 'string' ? params.html : '';
    const text = typeof params.text === 'string' ? params.text : '';
    if (!html && !text) {
      return {
        success: false,
        error: 'paste called with neither html nor text — nothing to paste. '
          + 'Pass params: {html: "<h2>...</h2>"} for rich text, or {text: "..."} for plain.',
        method: 'paste-empty',
      };
    }
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const inFrame = !!owning;
    const run = async (jsBody) => {
      const fn = `(function(){${jsBody}})()`;
      return inFrame ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    try { this._focusWindow(view); } catch (e) {}

    // 定位 + 聚焦 + 派发**必须在同一次帧内执行里完成**。拆成两步（先 prep 聚焦、
    // 再回来派发）会丢目标：OOPIF 里 focus() 之后 document.activeElement 的
    // 读回可能仍是旧值，且 Draft.js 这类编辑器把 paste 监听挂在**最内层的
    // contenteditable 面子节点**上（.public-DraftEditor-content）——事件从容器
    // 派发不会向下传播到子节点，监听器收不到，defaultPrevented 恒为 false。
    // 实测：B站 read-editor 拆两步派发 → 编辑器完全无反应；合并 + 选定最深层
    // 可编辑元素后成功。
    // 页面内"读回编辑器正文"的共用片段。参数是**已经在前面的表达式里定义好的
    // 变量名**（不是选择器），因为不同时机能拿到的句柄不同：paste 那一刻有
    // `ed`，之后重采样只能重新按 ref 查。
    //
    // 取"多个候选里最长的那个"而不是"第一个非空的"：页面上同时存在搜索框、
    // 标题框、正文编辑器时，第一个非空的很可能是别的东西（知乎顶部搜索框就
    // 这么骗过一次粘性校验）。而正文的长度必然最大 —— 这条启发式在
    // 知乎/掘金/CSDN/OSChina/B站 五个站上都成立。
    const landedProbe = (v) =>
      `var cands=[],push=function(n,s){if(n&&cands.length<6)cands.push([n,s]);};` +
      `push(${v},'target');` +
      // 深层 activeElement（穿透 shadow root）：编辑面常常在编辑器组件自己的
      // shadow DOM 里，document.activeElement 只到宿主元素。
      `try{var a=document.activeElement,g=0;while(a&&a.shadowRoot&&a.shadowRoot.activeElement&&g++<8)a=a.shadowRoot.activeElement;push(a,'active');}catch(_e){}` +
      // 目标内部的第一个编辑面（Draft.js / ProseMirror 的正文都是容器里的子节点）
      `try{var q=${v}&&${v}.querySelector&&${v}.querySelector('[contenteditable=true],textarea,.cm-content,.ProseMirror,[data-lexical-editor=true]');push(q,'inner');}catch(_e){}` +
      // 上层编辑器容器：目标可能只是工具栏/占位层，正文在它的祖先里
      `try{var hh=${v}&&${v}.closest&&${v}.closest('.cm-editor,.cm-scroller,.CodeMirror,.ProseMirror,.DraftEditor-root,[contenteditable=true],form,article,main');push(hh,'host');}catch(_e){}` +
      `var best={n:0,src:'',p:''};` +
      `for(var i=0;i<cands.length;i++){var e=cands[i][0],s=cands[i][1],t='';` +
      `try{t=(e.value!=null)?String(e.value):String(e.innerText||e.textContent||'');}catch(_e){}` +
      `t=t.replace(/\\s+/g,' ');var L=t.replace(/ /g,'').length;` +
      `if(L>best.n)best={n:L,src:s,p:t.slice(0,200)};}`;

    const payload = JSON.stringify({ html, text });
    const res = await run(
      `var p=${payload};` +
      `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return {ok:false,err:'no-ref'};` +
      // 选定真正的编辑面：el 自己可编辑就用 el；否则取内部第一个可编辑后代
      // （Draft.js/ProseMirror 的编辑面都是容器里的一个子 div）。
      `var ed=el;` +
      `var elEditable=(ed.contentEditable==='true')||(ed.tagName==='TEXTAREA')||(ed.tagName==='INPUT');` +
      `if(!elEditable&&ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
      `var editable=(ed.contentEditable==='true')||(ed.tagName==='TEXTAREA')||(ed.tagName==='INPUT');` +
      `if(!editable)return {ok:false,err:'not-editable'};` +
      `ed.focus();` +
      `var dt=new DataTransfer();` +
      `if(p.html)dt.setData('text/html',p.html);` +
      `dt.setData('text/plain',p.text||p.html.replace(/<[^>]+>/g,' ').replace(/&nbsp;/g,' ').replace(/\\s+/g,' ').trim());` +
      `var ev=new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true,composed:true});` +
      `var notPrevented=ed.dispatchEvent(ev);` +
      // 同步读一次：CodeMirror 6 / ProseMirror / Quill 都在 paste handler 里
      // 同步写文档，这一刻就能读到；异步提交的（Draft.js 走 setTimeout）
      // 读不到，交给后面的延迟采样。
      landedProbe('ed') +
      `return {ok:true,prevented:!notPrevented,tag:ed.tagName,landed0:best};`
    );
    if (!res || !res.ok) {
      return { success: false, error: (res && res.err) || 'paste failed', method: 'synthetic-clipboard-event' };
    }
    // 编辑器没接管粘贴（prevented=false）= 页面对合成粘贴不买账。如实报告，
    // 并给出可操作建议，而不是报 success 让调用方以为内容进去了。
    if (!res.prevented) {
      return {
        success: false,
        error: 'paste event was not consumed by the page (defaultPrevented=false) — this editor likely listens on a different surface (e.g. a child element or shadow root). Try pasting into a child node ref, or fall back to setContent for plain text.',
        method: 'synthetic-clipboard-event',
        consumed: false,
      };
    }
    // 落盘校验：读回编辑器内容。
    //
    // 为什么不能只读一次、也不能只读 activeElement（2026-10-19 掘金实机）：
    //   掘金（CodeMirror 6）粘贴成功、正文完整，回执却是 landed_chars: 0。
    //   根因是读回走了 deepActive —— 那一刻 activeElement 并不是编辑面（编辑器
    //   把焦点放在 .cm-scroller 上，真正的内容在 .cm-content），于是读到空。
    //   调用方看到 0 就再粘一次，正文变成两份。**假阴性比漏报贵得多**：它直接
    //   诱发重复写入，而重复写入是这件工具最不该制造的事故。
    //
    // 所以现在：① 以**刚粘贴的那个元素**为主，activeElement / 内部编辑面 /
    // 上层容器依次兜底；② 三次采样（同步 / +350ms / +900ms）取最大值，覆盖
    // 异步提交；③ 真读不到时给 landed_chars: null 而不是 0 —— 0 是"确定空"，
    // null 是"读不到"，这两种事实对调用方的决策完全相反。
    let landed = res.landed0 && res.landed0.n > 0 ? res.landed0 : null;
    let samples = 1;
    for (const wait of [350, 900]) {
      if (landed) break;
      await new Promise((r) => setTimeout(r, wait));
      const again = await run(
        `var t=${findRefExpr(JSON.stringify(aiId))}||document.activeElement;if(!t)return {n:0,src:'none',p:''};` +
        landedProbe('t') + `return best;`
      ).catch(() => null);
      samples++;
      if (again && again.n > 0) landed = again;
    }
    const landedLen = landed ? landed.n : 0;
    if (!landedLen) {
      return {
        success: false,
        // 措辞从 "nothing landed"（断言）改成 "could not be read back"（观测）。
        // 前者在掘金那种场景里是错的 —— 它会把一次成功的粘贴报成失败，而
        // agent 对 success:false 的标准反应就是重试一次。
        error: 'paste was consumed but the editor content could not be read back — this is NOT proof that nothing landed (CodeMirror-style editors keep the document outside the focused node). '
          + 'Verify with get_value on the same ref before doing anything else; re-pasting on a live editor duplicates the content.',
        method: 'synthetic-clipboard-event',
        consumed: true,
        landed_chars: null,
        landed_verified: false,
        landed_samples: samples,
      };
    }
    return {
      success: true,
      method: 'synthetic-clipboard-event',
      consumed: true,
      in_frame: inFrame,
      landed_chars: landedLen,
      landed_verified: true,
      // 读回来源：'target' 最可信；'host' 是容器兜底，可能把页面别处的文字
      // 算进来 —— 长度只用于"有没有落地"，不做逐字比对，所以偏大是安全方向。
      landed_source: landed.src,
      ...(html && !text ? { landed_preview: landed.p || '' } : {}),
    };
  }

  // 文件上传（封面/附件等，跨框架通用）：HTMLInputElement[type=file] 只能由
  // DevTools 的 DOM.setFileInputFiles 写入真实文件路径（网页脚本无法伪造
  // FileList，preload 同样受限），对任何站点/上传组件一视同仁。找到目标 input
  // 的 objectId 后直接注入文件路径，等价于用户在系统文件选择器里选中。
  async _uploadViaCdp(view, aiId, filePath, tabId) {
    if (!this._canCdp(view)) return null;
    if (!filePath) throw new Error('upload requires a file path');
    const dbg = view.webContents.debugger;
    // 用 Runtime.evaluate 拿 objectId，不依赖 DOM nodeId 映射。不额外 click：
    // DOM.setFileInputFiles 会直接在目标 input 上写入文件并触发 change（等价于
    // 用户在系统选择器选中）；若再对它 click 会重新唤起系统文件框并清空 files，
    // 导致刚写入的状态被覆盖。由调用方负责先让上传组件就绪。
    const idRes = await dbg.sendCommand('Runtime.evaluate', {
      expression: `(function(){var el=${findRefExpr(JSON.stringify(aiId))};return el&&el.__proto__&&el.matches?el.matches('input[type=file],input')?el:null:null;})()`,
      returnByValue: false,
    });
    const objId = idRes && idRes.result && idRes.result.objectId;
    if (!objId) return null;
    // Once this command is attempted, the browser may already have assigned
    // input.files and fired change even when its acknowledgement is lost. A
    // later readback failure is therefore UNKNOWN, never permission to try a
    // second upload path that would dispatch another change event.
    try {
      await dbg.sendCommand('DOM.setFileInputFiles', { files: [filePath], objectId: objId });
    } catch (e) {
      return {
        success: false,
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'CDP file selection acknowledgement failed; the page may already have received change: ' + String((e && e.message) || e).slice(0, 160),
      };
    }
    // Readback proves selection only. Failure after the write cannot prove that
    // no change event or application-side upload was triggered.
    let ver;
    try {
      ver = await dbg.sendCommand('Runtime.evaluate', {
        expression: `(function(){var f=${findRefExpr(JSON.stringify(aiId))}.files;return f&&f.length>0?{name:f[0].name,size:f[0].size}:null;})()`,
        returnByValue: true,
      });
    } catch (e) {
      return {
        success: false,
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'CDP file selection was issued but input.files readback failed: ' + String((e && e.message) || e).slice(0, 160),
      };
    }
    const v = ver && ver.result && ver.result.value;
    if (!v) {
      return {
        success: false,
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'CDP file selection was issued but input.files readback was empty; do not select the file again before verifying the page',
      };
    }
    return { success: true, uploaded: v.name, size: v.size };
  }

  // 跨帧文件上传（含 OOPIF）。CDP 的 DOM.setFileInputFiles 需要顶层文档里的
  // nodeId/objectId，够不着 iframe 内部的 input —— B站封面上传、多数编辑器的
  // "插入图片"都在 iframe 里，实测只得出一条 "no file input found"。
  // 走到帧内：文件读成字节 → 在目标帧构造 File → DataTransfer 赋给 input.files
  // → 派发 change，与"用户在系统选择器里选中文件"等价。
  //
  // 三种状态的控件都要能对付（实测各站点轮流出现）：
  //   1. 目标本身就是 input[type=file] —— 直接写；
  //   2. 目标是容器，input 预挂在里面 —— 取容器里的第一个 file input；
  //   3. 容器里**一个 input 都没有**（组件在"已上传"状态下把上传区整个卸载了，
  //      CSDN 的封面就是：有封面时 .container-coverimage-box 里连
  //      .el-upload__input 都不存在）—— 临时接管 HTMLInputElement.prototype.click
  //      再把容器点开，捕获"点击时才创建"的那个 input。
  // 第 3 种是 target 写成 `.box .el-upload__input` 这类"指向 input 本身的选择器"
  // 时最容易踩的：整条选择器查不到元素，但它的祖先还在。所以 target 先展开成
  // 由长到短的回退候选（selectorAncestors），用第一个命中的祖先当锚点。
  async _uploadViaFrameJs(view, aiId, filePath, tabId) {
    if (!aiId) return null;
    if (!filePath) throw new Error('upload requires a file path');
    // 上传控件经常没有语义节点（B站的「本地上传」就是个纯 div 菜单项，AX 树里
    // 根本没有它），此时调用方给不出 ref，只能给 CSS 选择器。所以 target 先按
    // data-ai-id 找，找不到再当作选择器：先找帧、再找顶层文档。
    const target = String(aiId);
    // 由长到短的候选：`.a .b` → ['.a .b', '.a']。data-ai-id 形状的 target
    // 走 selectorAncestors 会原样返回单元素，行为不变。
    const cands = refGuard.selectorAncestors(target);
    let owning = await this._owningFrameFor(view, aiId, tabId);
    let inTop = false;
    if (!owning) {
      const probe = `(function(){var C=${JSON.stringify(cands)};for(var i=0;i<C.length;i++){try{if(document.querySelector(C[i]))return true;}catch(e){}}return false;})()`;
      for (const frame of (view.webContents.mainFrame.framesInSubtree || [])) {
        if (frame === view.webContents.mainFrame) continue;
        try { if (await frame.executeJavaScript(probe)) { owning = frame; break; } }
        catch (e) { /* skip */ }
      }
      if (!owning) {
        try { inTop = !!(await this.evaluate(probe, tabId)); } catch (e) { inTop = false; }
      }
    }
    if (!owning && !inTop) {
      // 连锚点都找不到：明确说"选择器没命中任何元素"，而不是笼统的
      // "no file input found"（后者会让人以为选择器命中了但里面没 input）。
      return {
        success: false,
        method: 'frame-file-inject',
        error: 'upload target not found: no element matches '
          + JSON.stringify(cands[0] || target) + (cands.length > 1 ? ' (nor its ancestors ' + JSON.stringify(cands.slice(1)) + ')' : '')
          + ' — pass the control that OPENS the file picker, or a CSS selector for it',
        candidates: cands,
      };
    }
    let buf;
    try { buf = fs.readFileSync(filePath); } catch (e) {
      return { success: false, method: 'frame-file-inject', error: 'cannot read file: ' + String((e && e.message) || e).slice(0, 160) };
    }
    const name = path.basename(filePath);
    const ext = name.toLowerCase().slice(name.lastIndexOf('.'));
    const mime = ext === '.png' ? 'image/png'
      : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg'
        : ext === '.webp' ? 'image/webp'
          : ext === '.gif' ? 'image/gif' : 'application/octet-stream';
    // 内联 base64 直接走 frame.executeJavaScript —— 不受 WS 侧 evaluate 的
    // 5000 字符守卫约束（那个守卫只拦 ui.evaluate 的 js 参数）。
    const b64 = buf.toString('base64');
    const refSel = JSON.stringify('[data-ai-id="' + target + '"]');
    const js = `(function(){
var C=${JSON.stringify(cands)};
var REF=${refSel};
var b64=${JSON.stringify(b64)};
var name=${JSON.stringify(name)};
var mime=${JSON.stringify(mime)};
function isFileInput(e){return !!e&&e.tagName==='INPUT'&&e.type==='file';}
function q(sel,root){try{return (root||document).querySelector(sel);}catch(e){return null;}}
// 1) 先按 data-ai-id 找（ref 才是权威），再按选择器候选由长到短找。
// 按 ref 找必须穿透 shadow：上传控件装在 Web Component 里时，顶层 querySelector
// 拿不到，报出来是 "no-el" —— 看起来像没有上传入口，实际是查询路径够不着。
var host=null,hostSel=null;
var byRef=${findRefExpr('REF')};
if(byRef){host=byRef;hostSel=REF;}
for(var i=0;i<C.length&&!host;i++){var el=q(C[i]);if(el){host=el;hostSel=C[i];break;}}
if(!host) return {ok:false,err:'no-el'};
// <label for=...> 的点击会由浏览器直接激活目标 input、绕过 JS 层拦截 → 系统文件框
// 会真的弹出来。所以遇到 label 先顺着 control 拿 input，拿不到就不点它。
// 找后代同样要穿透 shadow（findDescExpr 会下钻 el.shadowRoot）：宿主可能是
// <bili-*> 之类，真正的 input[type=file] 在它自己的影子树里。
function labelInput(el){try{var c=el.control;if(isFileInput(c))return c;var n=el.querySelector&&${findDescExpr('el', JSON.stringify('input[type=file]'))};if(n)return n;}catch(e){}return null;}
function find(root){
  if(!root)return null;
  if(isFileInput(root))return root;
  if(root.tagName==='LABEL'){var li=labelInput(root);if(li)return li;}
  var r=null;try{r=${findDescExpr('root', JSON.stringify('input[type=file]'))};}catch(e){r=null;}
  return r;
}
var inp=find(host),via='direct';
// 2) 点击捕获：接管原型 click（元素的 .click() 会走到这里），挡住系统框，
//    同时暂时让 showOpenFilePicker 挂起，避免 File System Access API 那条路漏网。
function captureOnce(t){
  if(!t)return null;
  var cap=null,proto=HTMLInputElement.prototype,orig=proto.click,origPicker=window.showOpenFilePicker;
  try{window.showOpenFilePicker=function(){return new Promise(function(){});};}catch(e){}
  proto.click=function(){if(this.type==='file'){cap=this;return;}try{return orig.apply(this,arguments);}catch(e){}};
  try{t.click();}catch(e){}
  try{proto.click=orig;}catch(e){}
  try{window.showOpenFilePicker=origPicker;}catch(e){}
  return cap;
}
var clicked=[];
if(!inp){
  inp=captureOnce(host);
  if(inp)via='click';
  else{
    clicked.push((host.className||host.tagName||'').toString().slice(0,40));
    // 3) 锚点自己点不出东西就往下探一层：只挑"长得像触发器"的、且真正可见的
    //    后代，最多 8 次就收手（每次点击都可能改变页面状态，不能无限试）。
    //    负向词表必须有：封面区里常驻一个「删除封面」按钮，类名带 cover，
    //    正向匹配会命中它 —— 一旦可见就会被点掉用户的封面。
    var RX=/upload|file|add|plus|replace|change|select|image|cover/i;
    var BAD=/remove|delete|del-|trash|clear|cancel|close|drop/i;
    var nodes=[],all=[];
    try{all=host.querySelectorAll('button,label,[role=button],a,div,span,i');}catch(e){all=[];}
    for(var k=0;k<all.length&&nodes.length<8;k++){
      var e2=all[k],cls=String(e2.className||''),tag=e2.tagName,role=e2.getAttribute&&e2.getAttribute('role');
      if(BAD.test(cls))continue;
      if(!(RX.test(cls)||tag==='BUTTON'||tag==='LABEL'||tag==='A'||role==='button'))continue;
      var rc=e2.getBoundingClientRect();
      if(rc.width<2||rc.height<2)continue;   // 不可见的不点（0×0 的多是布局占位）
      nodes.push(e2);
    }
    for(var j=0;j<nodes.length&&!inp;j++){
      var nd=nodes[j];
      if(nd.tagName==='LABEL'&&!labelInput(nd))continue;
      inp=captureOnce(nd);
      clicked.push((nd.className||nd.tagName||'').toString().slice(0,40));
      if(inp)via='click-descendant';
    }
  }
}
if(!inp)inp=find(host);
if(!inp)return {ok:false,err:'no-file-input',host_sel:hostSel,clicked:clicked};
if(!inp.isConnected){
  // 捕获到的 input 往往是"创建了但还没插进文档"（组件打算点完就丢），
  // 挂在锚点下、藏起来：change 才能沿组件自己的 DOM 树冒泡到它的委托处理器。
  try{inp.style.display='none';host.appendChild(inp);}catch(e){}
}
var bin=atob(b64),n=bin.length,arr=new Uint8Array(n);
for(var m=0;m<n;m++)arr[m]=bin.charCodeAt(m);
var file=new File([arr],name,{type:mime});
var dt=new DataTransfer();dt.items.add(file);
inp.files=dt.files;
inp.dispatchEvent(new Event('change',{bubbles:true}));
return {ok:true,name:file.name,size:file.size,via:via,host_sel:hostSel,clicked:clicked};
})()`;
    let res;
    try {
      // The injected page script may click the upload trigger, assign FileList
      // and dispatch change. A lost execution acknowledgement cannot be retried
      // via another path because the site may already have started uploading.
      res = owning ? await owning.executeJavaScript(js) : await this.evaluate(js, tabId);
    } catch (e) {
      return {
        success: false,
        method: 'frame-file-inject',
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'frame file selection acknowledgement failed; the page may already have received change: ' + String((e && e.message) || e).slice(0, 160),
      };
    }
    if (!res) {
      return {
        success: false,
        method: 'frame-file-inject',
        selection_outcome: 'unknown',
        upload_stage: 'selection_unknown',
        upload_completion: 'unverified',
        retry: 'verify_first',
        error: 'frame file selection script returned no receipt; the page may already have received change',
      };
    }
    if (!res.ok) {
      const err = res.err || 'upload-failed';
      if (err === 'no-file-input') {
        return {
          success: false,
          method: 'frame-file-inject',
          error: 'found ' + JSON.stringify((res && res.host_sel) || target)
            + ' but no <input type=file> appeared after clicking it'
            + ' (clicked: ' + JSON.stringify((res && res.clicked) || []) + ')'
            + ' — pass the element that OPENS the file picker (e.g. the "upload local file" menu item) as target',
          candidates: cands,
        };
      }
      return { success: false, method: 'frame-file-inject', error: err, candidates: cands };
    }
    // in_frame 如实反映实际执行位置：顶层文档上传（CSDN 那种）不应报 true。
    return {
      success: true,
      method: 'frame-file-inject',
      uploaded: res.name,
      size: res.size,
      in_frame: !!owning,
      // 上传组件可能有三种入口状态，回执如实说明用了哪条路：
      //   direct = input 本来就在；click = 点了锚点才创建；
      //   click-descendant = 锚点里再往下探了一层才点出 input。
      resolved_by: res.via || 'direct',
      host_sel: res.host_sel === refSel ? '[data-ai-id]' : (res.host_sel || null),
    };
  }

  // 通用文本输入（type/setContent 共用）：先让窗口/视图拿到焦点，再在页面里
  // DOM 原生聚焦（一次 evaluate 同步完成）→ CDP 受信 Cmd+A 全选 + Delete 清空
  // → 逐字符受信键入 + Enter。清空必须走编辑器自身的受信按键链路：Draft 等
  // 编辑器是受控组件，DOM 直接改（execCommand/clearContent）不会同步内部
  // EditorState，后续输入会被忽略（知乎正文 execCommand 清空后输入丢失证实）。
  // Cmd+A 触发编辑器自身 selectAll，Delete 触发 removeRange——但 Draft 的选区
  // 更新是异步的（React 渲染提交），Delete 必须在全选提交后发出，否则落在旧
  // 选区上。逐字符走 Input.dispatchKeyEvent（rawKeyDown/char/keyUp，仅 char
  // 携带 text），等价真实键盘输入，编辑器会应用当前行内样式（加粗/斜体）；
  // Input.insertText 是 IME 插入路径，会丢失行内样式。
  // 不识别编辑器框架；失败返回错误，由 agent 重读重试。
  async _inputViaCdp(view, aiId, text, tabId, opts = {}) {
    if (!this._canCdp(view)) return null;
    const owning = await this._owningFrameFor(view, aiId, tabId);
    const inFrame = !!owning;
    // Run a JS snippet either in the owning frame (OOPIF) or the top frame.
    const run = async (jsBody) => {
      const fn = `(function(){${jsBody}})()`;
      return inFrame ? owning.executeJavaScript(fn) : this.evaluate(fn, tabId);
    };
    // 先激活窗口/视图，再在页面内聚焦（顺序保证渲染进程处于激活态）。
    // 被遮挡时窗口 visibilityState=hidden，键盘事件同样会被渲染器丢弃。
    try {
    // 抢焦点会打断人正在做的事（agent 干活时人几乎不能用电脑）。
    // 策略见 _focusWindow：默认只保证窗口可见，不把它拽到最前、不抢焦点。
    this._focusWindow(view);
    } catch(e) {}
    // 定位可编辑区并原生聚焦（不做 DOM 全选——交给 Cmd+A 受信按键）
    const prep = await run(
      `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return {ok:false,err:'no-ref'};` +
      `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
      `var editable=(ed.contentEditable==='true')||(ed.tagName==='TEXTAREA')||(ed.tagName==='INPUT');` +
      `if(!editable)return {ok:false,err:'not-editable'};` +
      `ed.focus();` +
      // focus() 到底有没有生效，必须当场读，不能假设。
      // 实测（Notion，2026-10-30）：空段落的 contenteditable 拿到 focus() 之后
      // document.activeElement 仍是 BODY —— 它要一次真实点击才进入编辑态。
      // 于是后续的受信按键全打到页面上，而校验读到"没写进去"，报 Input not verified。
      // 那不是"打字失败"，是"没坐上光标"。
      `var a=document.activeElement;` +
      `var took=(a===ed)||(ed.contains&&ed.contains(a))||(a&&a.contains&&a.contains(ed));` +
      `var isCE=(ed.contentEditable==='true');` +
      `return {ok:true,focus_took:!!took,kind:isCE?'ce':'input'};`
    );
    if (!prep || !prep.ok) return null;
    // contenteditable **一律**先来一次真实指针点击，不能只 focus()。
    //
    // 实测（Notion，2026-10-30）：空段落的 contenteditable 调 focus() 之后
    // document.activeElement 确实等于它（所以"焦点有没有坐上"这个判据看不出问题），
    // 但编辑器**没进入编辑态** —— 随后的受信按键全部落空，校验读到空，报
    // Input not verified。真人点一下之后 activeElement 会交给编辑器自己的容器，
    // 按键才生效。也就是说：对这一类块编辑器，"焦点"不等于"可输入"。
    //
    // ⚠️ 点完**不要**再对叶子 focus()。踩过：点开之后补一个 ed.focus() 把焦点从
    // 编辑器容器抢回叶子，编辑态当场被打断，症状与没点一模一样（实测两次）。
    // 点完保持原样，让编辑器自己放光标；type 的 at 定位在后面的选区块里做。
    //
    // input/textarea 不加这一步：原生控件 focus 就够，多点一下反而会把光标
    // 挪到中段（type 的 at:'end' 语义会变）。
    if (prep.kind === 'ce' || prep.focus_took === false) {
      let focusOutcome;
      try {
        // `tabId` is the actual parameter; using a free `tid` here used to throw
        // ReferenceError, which the old empty catch silently swallowed. That
        // skipped the trusted click and still let keyboard events continue.
        focusOutcome = await this._cdpPointerTarget(view, 'click', aiId, tabId);
      } catch (e) {
        return {
          success: false,
          error: 'input_focus_click_unknown: ' + String((e && e.message) || e).slice(0, 160),
          method: 'cdp-input-focus-click',
          click_outcome: 'partial_or_unknown',
          retry: 'verify_first',
        };
      }
      if (!focusOutcome || focusOutcome.status !== 'dispatched') {
        const status = focusOutcome && focusOutcome.status;
        const allowed = new Set(['blocked', 'target_missing', 'unavailable_before_dispatch', 'partial_or_unknown']);
        const clickOutcome = allowed.has(status) ? status : 'unavailable_before_dispatch';
        const reason = focusOutcome && focusOutcome.reason ? ': ' + String(focusOutcome.reason).slice(0, 160) : '';
        return {
          success: false,
          error: 'input_focus_click_failed (' + clickOutcome + ')' + reason,
          method: 'cdp-input-focus-click',
          click_outcome: clickOutcome,
          ...(clickOutcome === 'partial_or_unknown' ? { retry: 'verify_first' } : {}),
          ...(focusOutcome && focusOutcome.hit_test ? { hit_test: focusOutcome.hit_test } : {}),
        };
      }
      await new Promise((r) => setTimeout(r, 150)); // 等编辑器切进编辑态
    }
    // 清空收尾：拆掉残留的空块外壳。selectAll + 受信 Delete 只删文本不删外层块
    // 标签，浏览器会保留至少一个空块承载光标 —— 清一个 H2 段落得到的是
    // `<h2><br></h2>` 而不是空。残留外壳会让随后的排版一层层嵌进旧外壳（实测出现
    // h2>blockquote>pre>ul>li 的套娃），editor_blocks 的 role 也随之失真。
    // 只在"确实已经没有文本内容"时拆，有内容的块一个都不动。
    const stripEmptyShells = () => run(
      // 与上面 prep 同一口径（穿透 shadow 的 findRefExpr）。两处必须一致：
      // prep 认得的元素、这里也要认得，否则"清空校验"读到空、把已经清干净的
      // 编辑器判成没清掉，接着又拆一遍。
      `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return false;` +
      `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
      `if(ed.tagName==='INPUT'||ed.tagName==='TEXTAREA')return false;` +
      `if(ed.contentEditable!=='true')return false;` +
      `if((ed.innerText||'').trim()!=='')return false;` +
      `var BLOCK=/^(H1|H2|H3|H4|H5|H6|P|BLOCKQUOTE|PRE|UL|OL|LI|DIV|SECTION|ARTICLE)$/;` +
      `for(var g=0;g<12;g++){` +
      `if(ed.children.length!==1)break;` +
      `var k=ed.children[0];` +
      `if(!BLOCK.test(k.tagName))break;` +
      `if((k.innerText||'').trim()!=='')break;` +
      `while(k.firstChild)ed.insertBefore(k.firstChild,k);` +
      `ed.removeChild(k);}` +
      `return true;`
    );
    // clear 时先拆一遍：编辑器可能已经是"空但带外壳"的状态，不拆的话下面的
    // 幂等短路会把它当成"已经是空的"直接返回，外壳就永远留在那儿。
    if (!text) await stripEmptyShells();
    // 校验用的归一化，依次做三件事：
    //   1. \r\n 统一成 \n（Windows 换行与受信 Enter 产出的 \r 不该算差异）；
    //   2. 压掉"排版空白"（空格/tab），但换行本身必须参与比对 —— 把 \s 全剥掉
    //      会让 "a\nb\nc" 与 "abc" 等价，段落结构丢了还判成功，那是谎报；
    //   3. 连续换行压成一个。
    // 第 3 条来自实测：contenteditable 编辑器（Quill/ProseMirror/Slate…）普遍把
    // 一个语义换行渲染成一串 \n —— 往 B站 read-editor 输入 "AA\nBB"，读回是
    // "AA\n\nBB"。逐字比对必然失配，于是**内容明明写进去了却回 success:false /
    // cdp-input-failed**，调用方据此重试或放弃，而页面其实已经是想要的样子。
    // 压缩换行仍然保留"有没有分段"这一层信息，只是不再纠结分了几层。
    const norm = normalizeInputText;
    const skeletal = skeletalInputText;
    // 幂等短路：若可编辑区当前内容已恰好等于目标文本，直接返回而不做清空+重打。
    // 每次全量重写都会把草稿标脏，重新触发编辑器自身的"草稿备份"/版本气泡——对
    // 相同文本的重复调用（重试/校正）不应让它反复闪烁。
    const curText = await run(
      `var e=${deepActiveExpr()};return (e&&(e.innerText||e.value||''))||'';`
    );
    if (norm(curText) === norm(text)) {
      // "目标就是当前内容" 与 "目标本来就是空的" 必须区分开。
      // 后者几乎总是调用方的错误：ui.act 的 WS 契约把动作参数放在 params.params
      // 里（params.params.text），照着 MCP 的扁平形状写成 params.text 就会静默
      // 变成空文本 —— 而空字段恰好命中下面的短路，于是**什么都没打却报
      // success / method=cdp-input-unchanged**。这正是本项目最忌讳的谎报。
      // 实测就是这样被发现的：调用回执"成功"，输入框却仍是空的。
      if (!text) {
        return {
          success: false,
          error: 'type called with empty text — nothing was typed. '
            + 'Over WS the action params go in params.params (e.g. {action:"type", target:"<id>", params:{text:"..."}}), '
            + 'not at the top level. Use action:"clear" to empty a field.',
          method: 'cdp-input-empty-text',
          chars: 0,
        };
      }
      return { success: true, method: 'cdp-input-unchanged', changes: 0, chars: 0 };
    }
    const dbg = view.webContents.debugger;
    const send = (method, params) => dbg.sendCommand(method, params);
    // 全选 + 整段删除。刻意不发送受信 Cmd+A：在本应用里注入受信 Cmd+A 会触发
    // macOS 的应用 About 面板（原生 NSAlert，"版本"弹窗），每次输入都弹。故全选
    // 一律走页内程序化选择。顶层文本流(contenteditable/input/textarea)用 Range/
    // setSelectionRange(_selectAllFallback) + 受信 Delete;OOPIF 子帧编辑器不做受信
    // 删除(受信 Delete 前是 DOM-Range 选区,部分富文本编辑器不把这些选区同步进自身
    // EditorState,Delete 落空→clear 无效),改为在所属帧内 execCommand selectAll+delete,
    // 走编辑器原生选区/删除链路,B站 read-editor 验证可被清到空。顶层路径行为不变。
    // 追加模式（type）：不清空，只把光标放到指定位置 —— 这样"插入话题标签后
    // 继续写正文"才成立。at: 'end' | 'start' | 'cursor'（cursor 表示不干预）。
    const replace = opts.replace !== false;
    if (!replace) {
      const at = opts.at === 'start' || opts.at === 'cursor' ? opts.at : 'end';
      if (at !== 'cursor') {
        await run(
          `var el=${findRefExpr(JSON.stringify(String(aiId)))};if(!el)return false;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
          `if(ed.tagName==='INPUT'||ed.tagName==='TEXTAREA'){var L=(ed.value||'').length;` +
          `var p=(${JSON.stringify(at)}==='start')?0:L;try{ed.setSelectionRange(p,p);}catch(e){}return true;}` +
          `if(ed.contentEditable!=='true')return false;` +
          `try{var r=document.createRange();r.selectNodeContents(ed);` +
          `r.collapse(${JSON.stringify(at)}==='start');` +
          `var s=window.getSelection();s.removeAllRanges();s.addRange(r);return true;}catch(e){return false;}`
        );
        await new Promise((r) => setTimeout(r, 80)); // 等光标位置同步进编辑器状态
      }
    } else {
      const cleared = inFrame
        ? await this._clearInFrame(owning, aiId)
        : await (async () => {
            await this._selectAllFallback(view, aiId, tabId, null);
            await new Promise((r) => setTimeout(r, 120)); // 等选区同步进框架状态
            await this._cdpKey(send, { key: 'Delete', code: 'Delete', vk: 46, mod: 0 });
            await new Promise((r) => setTimeout(r, 80)); // 等删除后的空状态提交
            return true;
          })();
      if (!cleared && text) {
        // 清空失败但目标非空：先不空转，仍尝试继续键入（若编辑器未清空，键入会拼接而非替换）。
        await this._cdpKey(send, { key: 'Delete', code: 'Delete', vk: 46, mod: 0 });
      }
      if (!text) {
        // selectAll + 受信 Delete 对**多块内容**可能清不干净。此前每段都被
        // type 整篇替换掉所以没暴露；type 改为追加语义后编辑器会累积多段，
        // 实测残留 "第一段<div>第二段</div><h2>第三段</h2>"。因此清完校验一次，
        // 仍有文本就换编辑器原生 selectAll+delete 再清一遍。
        const left = await run(
          `var el=${findRefExpr(JSON.stringify(String(aiId)))};if(!el)return 0;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
          `return String((ed.innerText!=null?ed.innerText:ed.value)||'').trim().length;`
        );
        if (left > 0) {
          await run(
            `var el=${findRefExpr(JSON.stringify(String(aiId)))};if(!el)return false;` +
            `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
            `try{ed.focus();document.execCommand('selectAll');document.execCommand('delete');}catch(e){}return true;`
          );
          await new Promise((r) => setTimeout(r, 150)); // 等编辑器状态提交
        }
        await stripEmptyShells();
      }
    }
    const paras = String(text == null ? '' : text).split('\n');
    // 段落内容快照：用来判断"这一下 Enter 到底有没有生效"。
    const snap = () => run(
      `var e=${deepActiveExpr()};var t=String((e&&(e.innerText||e.value))||'');` +
      `var b=(e&&e.querySelectorAll)?e.querySelectorAll('p,div,br').length:0;` +
      `return {len:t.length,nl:(t.match(/\\n/g)||[]).length,blocks:b};`
    );
    for (let i = 0; i < paras.length; i++) {
      if (paras[i]) await this._typeChars(send, paras[i]);
      if (i < paras.length - 1) {
        // 段间换行。富文本编辑器（ProseMirror/Draft…）自己接 keydown 处理
        // Enter 并已分好段；原生 textarea / 原生 contenteditable 没人接管，
        // 而 rawKeyDown 不带 text 时默认编辑动作不触发 —— 换行会静默丢失。
        // 故：先发受信 Enter，若内容毫无变化（说明没人处理它），再补一个带
        // text 的 char 事件把换行真正插进去。给已分段的编辑器补发会多插空行，
        // 所以这一步必须"看效果再决定"，不能无脑补。
        const before = await snap();
        await this._cdpKey(send, { key: 'Enter', code: 'Enter', vk: 13, mod: 0 });
        const after = await snap();
        const moved =
          Number(after && after.len) > Number(before && before.len) ||
          Number(after && after.nl) > Number(before && before.nl) ||
          Number(after && after.blocks) > Number(before && before.blocks);
        if (!moved) await this._cdpKey(send, { key: '\r', code: 'Enter', vk: 13, mod: 0, text: '\r' });
      }
    }
    // 通用校验：非空文本要求内容包含目标文本；空文本要求已清空（只允许空块残留）。
    // 任一框架均可，无占位符/块数特判。
    const after = await run(
      `var e=${deepActiveExpr()};return {text:(e.innerText||e.value||'')};`
    );
    const want = norm(text);
    const got = norm(after && after.text);
    // 收尾：主动失焦。这是"人一定会做、脚本不会做"的那个动作。
    //
    // 实测（阿里巴巴商品发布页，SellOInput 表单层，2026-11-29）：标题这类字段
    // 在输入过程中只更新**内层草稿**，要等 blur 才提交给表单数据源。不 blur 就
    // 点保存 → 提交上去的是旧标题，而且页面随后把输入框回滚成旧值 —— 用户看到
    // 的就是"agent 明明改了，保存的还是改之前的内容"。
    // 证据：type 打进 128 字符后，内层 Input/Config 三层都是 128，外层 SellOInput
    // 还停在 125；手动 blur 一下，整条链立刻全部变成 128。
    //
    // 只处理 input/textarea：contenteditable 编辑器的提交机制不同（多为实时
    // onChange），blur 可能打断正在进行的组稿，不动它。
    const blurAfterInput = async () => {
      try {
        const r = await run(
          `var el=${findRefExpr(JSON.stringify(String(aiId)))};if(!el)return false;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('input,textarea'))};if(inner)ed=inner;}` +
          `if(ed.tagName!=='INPUT'&&ed.tagName!=='TEXTAREA')return false;` +
          `if(document.activeElement!==ed)return false;` +
          `ed.blur();return true;`
        );
        return r === true;
      } catch (e) {
        return false; // 收尾只是加分项，失败不改写已经核实过的结果
      }
    };
    // clear（空目标）：允许残留空块外壳 —— 编辑器永远乐于留下一个空 <p>。
    const ok = want ? got.includes(want) : skeletal(got) === '';
    if (ok) {
      const blurred = await blurAfterInput();
      return { success: true, method: 'cdp-input', chars: (after && after.text) ? after.text.length : 0, committed_by_blur: blurred };
    }
    // 焦点复核：**焦点不等于我们写的那个编辑器**。
    //
    // 实测（Notion，2026-10-30）：清空一个空段落之后，Notion 把焦点交还给页面
    // （activeElement 变回 BODY），于是 deepActive 读到的是整页文本；而目标块其实
    // 已经空了 —— 明明成功却报 Input not verified。这是**假阴性**，比失败更危险：
    // agent 会重试，对 type 就是写入两份重复内容。
    //
    // 所以失败时再按"我们解析出来的那个可编辑元素"读一次。命中就如实给成功并标明
    // 依据来源。它不会掩盖真错位：文字若落到别的输入框，目标元素里就不会有它。
    try {
      const tgt = await run(
        `var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return {ok:false};` +
        `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
        `return {ok:true,text:(ed.innerText||ed.value||'')};`
      );
      const tText = norm(tgt && tgt.text);
      const okTgt = tgt && tgt.ok && (want ? tText.includes(want) : skeletal(tText) === '');
      if (okTgt) {
        const blurred = await blurAfterInput();
        return {
          success: true,
          method: 'cdp-input',
          verified_by: 'target-element',
          chars: (tgt && tgt.text) ? tgt.text.length : 0,
          committed_by_blur: blurred,
          note: 'verified against the target element because focus moved away after the input (common in block editors after clear).',
        };
      }
    } catch (e) { /* 复核只是加分项，出错不影响下面的如实报错 */ }
    // 诊断：忽略全部空白后再比一次。相等说明东西其实打进去了、只是被编辑器
    // 重新排了版；不等说明大概率压根没落上去。两者的处置方式完全相反。
    const landed = want ? skeletal(after && after.text) === skeletal(text) : false;
    return {
      success: false,
      error: 'Input not verified — please re-read the tree and retry',
      method: 'cdp-input-failed',
      expected_chars: want.length,
      actual_chars: got.length,
      content_landed_ignoring_whitespace: landed,
      hint: landed
        ? 'the text matches once all whitespace is ignored — the editor most likely re-formatted line breaks/padding. Treat as applied and re-read the tree to confirm.'
        : 'the text does not match even after stripping whitespace — the input probably did not land. Check focus/target before retrying.',
    };
  }

  // OOPIF 内整段清空：在所属子帧上下文里聚焦 contenteditable，用 execCommand
  // selectAll + delete 走编辑器原生选区/删除链路（受信 Delete 前置 DOM-Range 选区对
  // 部分富文本编辑器无效）。返回是否已清到空。
  async _clearInFrame(frame, aiId) {
    try {
      const r = await frame.executeJavaScript(`(function(){
        var ref=${findRefExpr(JSON.stringify(aiId))};if(!ref)return {ok:false,reason:'no-ref'};
        var e=ref;if(ref.querySelector){var inner=${findDescExpr('ref', JSON.stringify('[contenteditable="true"],textarea,input[type="text"],input[type="search"],input[type="title"],input:not([type])'))};if(inner)e=inner;}
        var isInput=(e.tagName==='INPUT'||e.tagName==='TEXTAREA');
        var isCE=e.contentEditable==='true';
        if(!(isInput||isCE))return {ok:false,reason:'not-editable'};
        e.focus();
        var ae=document.activeElement&&(document.activeElement===e?'same':'other:'+(document.activeElement.tagName||''));
        var sa=false;
        if(isCE){ sa=document.execCommand('selectAll'); }
        else if(isInput){ var len=(e.value||'').length; if(len){ try{e.setSelectionRange(0,len);}catch(_){ if(e.select)e.select(); } } }
        var del=document.execCommand('delete');
        var txt=isInput?(e.value||''):(e.innerText||e.textContent||'');
        return {ok:txt.trim()==='',sa:!!sa,del:!!del,left:(txt||'').trim().length,ae:ae};
      })()`);
      if (!(r && r.ok)) console.error('[clearInFrame] FAIL', JSON.stringify(r));
      return !!(r && r.ok);
    } catch (e) { console.error('[clearInFrame] THROW', e.message); return false; }
  }

  // 全选回退：Cmd+A 后选区仍为空时，用浏览器原生选区 API 选中可编辑区全部文本。
  // 返回 true 表示已有非空选区（Cmd+A 已生效或回退成功）；框架通过
  // selectionchange 同步内部状态，随后的受信 Delete 即可整段删除。
  async _selectAllFallback(view, aiId, tabId, frame) {
    const r = frame
      ? await frame.executeJavaScript(
          `(function(){var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return false;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
          `var s=window.getSelection();` +
          `if(s&&!s.isCollapsed&&s.toString().length>0)return true;` +
          `if(ed.tagName==='TEXTAREA'||ed.tagName==='INPUT'){var v=ed.value||'';if(v){ed.focus();ed.setSelectionRange(0,v.length);}return v.length>0;}` +
          `var walker=document.createTreeWalker(ed,NodeFilter.SHOW_TEXT);` +
          `var first=null,last=null,t;` +
          `while(t=walker.nextNode()){if(t.nodeValue&&t.nodeValue.length){if(!first)first=t;last=t;}}` +
          `if(!first)return false;` +
          `var rng=document.createRange();rng.setStart(first,0);rng.setEnd(last,last.nodeValue.length);` +
          `s.removeAllRanges();s.addRange(rng);` +
          `return rng.toString().length>0;})()`)
      : await this.evaluate(
          `(function(){var el=${findRefExpr(JSON.stringify(aiId))};if(!el)return false;` +
          `var ed=el;if(ed.querySelector){var inner=${findDescExpr('ed', JSON.stringify('[contenteditable=true],input,textarea'))};if(inner)ed=inner;}` +
          `var s=window.getSelection();` +
          `if(s&&!s.isCollapsed&&s.toString().length>0)return true;` +
          `if(ed.tagName==='TEXTAREA'||ed.tagName==='INPUT'){var v=ed.value||'';if(v){ed.focus();ed.setSelectionRange(0,v.length);}return v.length>0;}` +
          `var walker=document.createTreeWalker(ed,NodeFilter.SHOW_TEXT);` +
          `var first=null,last=null,t;` +
          `while(t=walker.nextNode()){if(t.nodeValue&&t.nodeValue.length){if(!first)first=t;last=t;}}` +
          `if(!first)return false;` +
          `var rng=document.createRange();rng.setStart(first,0);rng.setEnd(last,last.nodeValue.length);` +
          `s.removeAllRanges();s.addRange(rng);` +
          `return rng.toString().length>0;})()`,
          tabId);
    return !!r;
  }

  // 逐字符受信键入：rawKeyDown→char→keyUp，等价真实键盘输入。
  // 注意：text 字段对 keyDown 和 char 事件都会插入文本，若 keyDown 也带 text 会
  // 造成每个字符插入两遍（知乎标题曾出现"测测试试标标题题"）；rawKeyDown 会忽略
  // text，按下事件不携带文本，仅 char 事件携带，与 Puppeteer keyboard.type 一致。
  // 编辑器（Draft/ProseMirror/Quill…）会按当前光标处的行内样式应用格式。
  async _typeChars(send, text) {
    for (const ch of Array.from(text)) {
      // 每个字符都要带**真实键盘的 code / virtualKeyCode**。
      //
      // 曾经这里硬编码 `code:'', windowsVirtualKeyCode:0` —— 事件本身能落进
      // input（DOM 值确实变了），所以长期没被发现。但页面里凡是"判断这次输入
      // 是不是真人敲的"逻辑都会因此走另一条分支：
      //   实测（阿里巴巴商品发布页，SellOInput 表单层，2026-11-29）：
      //   标题框 DOM 改成 StairsB、内层 Input 组件的 value 也跟着变了，但
      //   SellOInput（外层表单）的 value 纹丝不动 → 点保存提交的是旧标题，
      //   页面随后还把输入框回滚成旧值。事件序列（keydown/beforeinput/input/
      //   keyup，全 isTrusted）与真人一致，唯一差别就是 code='' 和 keyCode=0。
      // 用 keySpec 补齐后与真实键盘同形：KeyA/65、Digit1/49、Space/32…
      const spec = keySpec(ch);
      if (!spec) {
        // Unicode / 当前物理键盘无法表达的字符没有可靠的 key/code/vk 三元组。
        // 不伪造 ASCII/Unicode 码点当虚拟键码；CDP insertText 走 Chromium 文本输入路径。
        await send('Input.insertText', { text: ch });
        continue;
      }
      const base = {
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.vk,
        nativeVirtualKeyCode: spec.vk,
        modifiers: spec.mod,
      };
      await send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
      await send('Input.dispatchKeyEvent', { ...base, type: 'char', text: ch, unmodifiedText: ch });
      await send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    }
  }

  // === Tab lifecycle ===

  /**
   * 把刚创建的子标签移动到来源标签之后。Map 顺序就是标签栏顺序，
   * 因此在这里统一调整，不能让每个开页入口各自维护一套排序。
   */
  _insertTabAfter(tabId, openerTabId) {
    if (tabId === openerTabId || !this.tabs.has(tabId) || !this.tabs.has(openerTabId)) return false;

    const entries = [...this.tabs.entries()];
    const tabEntry = entries.find(([id]) => id === tabId);
    const remaining = entries.filter(([id]) => id !== tabId);
    const openerIndex = remaining.findIndex(([id]) => id === openerTabId);
    if (!tabEntry || openerIndex < 0) return false;

    remaining.splice(openerIndex + 1, 0, tabEntry);
    this.tabs.clear();
    for (const [id, view] of remaining) this.tabs.set(id, view);
    return true;
  }

  /**
   * 新建标签页。
   *
   * @param {string|null} url
   * @param {{show?: boolean, insertAfterTabId?: number}} [opts]
   *   insertAfterTabId 用于 target=_blank/window.open/右键开链接：把新页放到来源页后面。
   *   show=false 时**不把人眼前的页面顶掉**：
   *   视图保持不挂进窗口，但几何照算、脚本照跑、截图照出（后台标签页的完整能力
   *   有 `npm run background` 钉住）。默认 true 是给"人自己点的"和内部调用用的，
   *   agent 侧由 ws_server 显式传 false（见 shared/tab_route.cjs 的说明）。
   */
  newTab(url = null, opts = {}) {
    // 缺 preload 的症状是"每一条读树都超时"，而没有一条错误信息指向它。
    // 这里做一次性自检并落盘：宁可多一条 error_log，也不要让人从超时反推。
    if (this._preloadReported !== true) {
      let ok = false;
      try { ok = !!this._preloadPath && fs.existsSync(this._preloadPath); } catch (_e) { ok = false; }
      if (!ok) {
        this._preloadReported = true;
        console.error('[page_manager] preload missing:', this._preloadPath);
        recordError('preload_missing', {
          path: String(this._preloadPath),
          hint: 'Views will load but no bridge is injected — every get_tree/evaluate/act will time out. Check that src/preload/bridge.cjs is packaged.',
        });
      }
    }
    const tabId = ++this.tabCounter;
    const self = this;
    // 具名身份必须**先** ensure 再建视图。
    // 只把 partition 字符串交给 Electron 的话，它会隐式建一个没人登记的
    // session：钩子没装（下载/权限静默失效）、profileOf 反查不到（继承断链）、
    // 也不计入上限。ensure 是唯一入口。
    let partition = config.viewPartition;
    if (!opts.view && opts.profile && opts.profile !== profileUtil.PUBLIC) {
      if (!this._pool) {
        // 没有池子就**不能**悄悄落到公共池：调用方点名了身份，静默给一份别人的
        // 登录态是最坏的失败形态。这里只会在单测/非 Electron 环境发生。
        throw new profileUtil.ProfileError('profile_not_supported', 'named profiles require the session pool');
      }
      this._pool.ensure(opts.profile);   // 可能抛 profile_limit / invalid_profile / profile_busy
      partition = this._pool.partitionOf(opts.profile);
    }
    // 视图可以由外面建好传进来（见 setWindowOpenHandler 的 createWindow）：
    // 内核要求"新窗口"的 webContents 由我们承载，这样页面拿到的才是真实
    // WindowProxy，而它落的仍然是我们的一页 —— 不产生第二个窗口。
    const view = opts.view || createView({
      webPreferences: {
        preload: this._preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        // Required for the CommonJS preload (bridge.cjs) to `require()` local
        // modules (./extractor.cjs, ./actions.cjs, ./watcher.cjs). A sandboxed
        // preload can only require Electron's whitelist. Security is unchanged:
        // nodeIntegration stays false + contextIsolation true, so page code
        // has no Node access regardless of the OS-level renderer sandbox.
        sandbox: false,
        // 身份在**创建这一刻**定死（webContents 的 session 终身不可换）。
        // 公共身份/没有池子时仍是 config.viewPartition —— 与 2.8.3 完全一致。
        // 钩子由 installSessionHooks(同一个 session) 装，两处必须用同一份解析。
        partition,
        persistStorage: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    });
    this.tabs.set(tabId, view);
    this._observationStates.set(tabId, pageObservation.createState({ tabId, webContents: view.webContents, initialDocumentEpoch: opts.navDone === true ? 1 : 0 }));
    if (Number.isInteger(opts.insertAfterTabId)) {
      this._insertTabAfter(tabId, opts.insertAfterTabId);
    }
    // ⚠️ 表面必须不透明 —— "谁可见"不能只靠 z 序（2026-11-02 根因修复）。
    //
    // 所有标签页的视图都常驻窗口、叠在**同一块 bounds** 上（为什么不"不显示就不挂"
    // 见下面 2026-10-28 那段：没挂进窗口的视图没有合成表面，ui.screenshot 直接
    // 0 字节），可见与否只由 `_raiseView` 的置顶决定。但 z 序只决定
    // **谁在上面**，不保证**上面那张不透**：视图的默认背景是透明的，于是
    // 一个根背景透明的页面作为顶层文档打开时，透明像素会把**下面那张视图**照出来 ——
    // 也就是另一个标签页的内容。实测现场（auth.smartedu.cn/uias/login，按 iframe
    // 浮层设计、html/body 都是 rgba(0,0,0,0)）：活动标签页自己截出来的帧是
    // RGBA、86.3% 的像素 alpha<255，用户看到的就是"点登录，背景成了百度"，
    // 而透出来的正是上一次可见的那个百度标签页（它自己的帧是 RGB，0% 透明）。
    //
    // 设一个不透明底色 = 把真实浏览器的语义补回来：顶层页面背景透明时显示画布白，
    // 由这一张自己填白，下面那张永远不参与成像。判据见 e2e paint 的"活动标签页的
    // 帧不许有透明像素"。
    try { view.setBackgroundColor('#FFFFFF'); } catch (_) { /* 老版本没有这个方法 */ }
    // 归属在最早的这一刻定下来：后面所有涉及"组"的判断（上限、标签栏、关闭
    // 后清理空组）都读这一条，晚设一步就会出现"页已经在了、但没人认领"的窗口期。
    this._tabGroup.set(tabId, opts.group || tabGroup.HUMAN_GROUP);
    this._tabUsedAt.set(tabId, Date.now());
    // 组最近什么时候被用过：收养（ensureGroup ③）靠它挑"最可能还想接着干"的那一组。
    {
      const g = opts.group ? this._groups.get(opts.group) : null;
      if (g) g.lastUsedAt = Date.now();
    }
    // 每个标签页、从出生起就关掉后台节流。以前只在 setActive 里设，于是"从没
    // 被显示过"的标签页永远带着节流：定时器被拉长到 1s、rAF 停摆，站点的轮询/
    // 动画/自动保存全部变慢，而 agent 看起来只是"这一页有点慢"。
    try { view.webContents.setBackgroundThrottling(false); } catch (_) { /* 老版本没有这个方法 */ }
    // 声音在**出生的这一刻**就定下来。放在这里而不是等 setActive：agent 在后台开一页
    // 视频，从 newTab 到"人点开它"之间可能隔几分钟，晚设一步就是先响几分钟。
    // 如果这一页马上要顶到人眼前，下面的 setActive 会把它放开。
    this._applyMute(tabId);

    // Tabs created after a subscribe should inherit the CDP domains already
    // active, so network_response / js_error keep flowing without re-subscribing.
    // _ensureCdp attach + enable is idempotent (attach guarded by _cdpTabs).
    if (this._runtimeSubscribers.size > 0) this._ensureCdp(tabId, view, 'Runtime');
    // Network：默认在首个真实导航前就启用（不再等订阅），否则初始 HTML/API 与
    // 导航阶段发出的 POST 全部丢失 —— agent 永远拿不到它们的请求体。
    // 关闭开关：AI_BROWSER_NETWORK_CAPTURE=0 或 ui.network_configure{enabled:false}。
    this._ensureNetworkCapture(tabId, view);
    // window.open 垫片不在这里调：它返回的 Promise 要被下面的首次导航等
    // （见文件末尾 navWhenShimReady），在这里提前调会消耗掉首次注入。

    // 身份：先按 Electron 的方式设 UA（覆盖 CDP 就绪之前的请求），再把
    // UA-CH 元数据交给内核。两步用的是**同一个** config.identity，
    // 所以 UA、sec-ch-ua、navigator.userAgentData 不会各说一套。
    // AI_BROWSER_IDENTITY=0 时整层跳过，内核用自己那份身份（二分定位用）。
    if (config.identityEnabled) {
      view.webContents.setUserAgent(config.userAgent);
      this._applyIdentity(tabId, view);
    }

    // beforeunload：Electron 侧的等价物。**不处理它会静默拦住导航** —— 既没有
    // 对话框、也没有报错，表现成"点了链接/调了 navigate，页面就是不动"。
    // 策略和 CDP 那条路共用一套（shared/dialog_policy.cjs）：默认放行。
    view.webContents.on('will-prevent-unload', (e) => {
      const policy = this.dialogPolicy || dialogPolicy.policyFromEnv();
      if (dialogPolicy.allowUnload({ policy })) e.preventDefault();
    });

    // 页面与地址栏处于不同的 WebContentsView：点击页面不会让地址栏 renderer
    // 收到 DOM blur。以 Chromium 的 WebContents focus 事件作为唯一焦点交接信号。
    view.webContents.on('focus', () => {
      if (this.activeTab !== tabId || typeof this.onPageFocus !== 'function') return;
      try { this.onPageFocus(tabId); } catch (_) { /* chrome UI 通知不能影响页面 */ }
    });

    // 主框架换了一份文档 = 页面上那份草稿已经不存在了（提交走了，或者人重新加载）。
    // 只认这一条，不认页内导航：SPA 发私信、发评论走的是 pushState，那时候草稿
    // 还在（或者刚变成"提交出去的内容"），跟着清等于保护从来没生效过。
    view.webContents.on('did-navigate', (_e, navUrl) => {
      this._initialNavigationTabs.delete(tabId);
      this._setDraft(tabId, false);
      // 这一页现在真的打开了 → 从"失败名单"里划掉，下次返回可以落在它上面
      // （比如站点恢复了、用户点重试成功了）。
      try {
        const failed = this._failedNav.get(tabId);
        if (failed && navUrl) failed.delete(String(navUrl));
      } catch (_) { /* 记账失败不许影响导航 */ }
    });
    view.webContents.on('did-fail-load', (_e, _code, _description, _url, isMainFrame) => {
      if (isMainFrame !== false) this._initialNavigationTabs.delete(tabId);
    });
    // 风控墙的导航侧记录 + "上一页"追踪（判据要拿这一发对差，见 _recordCaptchaWall）。
    // 用 did-frame-navigate 而不是只挂 did-navigate：百度的验证经常藏在**子帧**里，
    // 主框架 URL 一个字都不变。
    view.webContents.on('did-frame-navigate', (_e, navUrl, httpCode, _statusText, isMainFrame, frameProcessId, frameRoutingId) => {
      const observation = self._observationState(tabId, view, true);
      const frameId = frameProcessId !== undefined && frameRoutingId !== undefined
        ? String(frameProcessId) + ':' + String(frameRoutingId)
        : (isMainFrame ? 'main' : undefined);
      const replaced = pageObservation.appendDocumentReplacement(observation, {
        frame_id: frameId, url: String(navUrl || ''), reason: 'frame_navigation',
      });
      if (isMainFrame) pageObservation.setWatcherReady(observation, false);
      if (replaced) self._broadcast('observation_change', {
        tab: tabId, events: [replaced], next_cursor: observation.eventCursor,
        document_epoch: observation.documentEpoch, semantic_revision: observation.semanticRevision,
      });
      try {
        const u = String(navUrl || '');
        // 只看真实的网络导航：我们自己的 loading.html 占位页把目标 URL 塞在 query 里，
        // 拿它匹配会记一条"自己撞了自己"的假现场。
        if (!/^https?:/i.test(u)) return;
        if (CAPTCHA_WALL_RE.test(u)) {
          this._recordCaptchaWall('nav', tabId, { url: u, status: httpCode, main_frame: !!isMainFrame });
        }
        if (isMainFrame) this._lastMainUrl.set(tabId, u);
      } catch (_) { /* 记录不许影响导航 */ }
    });
    view.webContents.on('did-navigate-in-page', (_e, navUrl, isMainFrame) => {
      const observation = self._observationState(tabId, view, true);
      const entry = pageObservation.appendChange(observation, {
        type: 'url_changed', url: String(navUrl || ''),
        frame_id: isMainFrame === false ? undefined : 'main', source: 'same_document_navigation',
      });
      if (entry) self._broadcast('observation_change', {
        tab: tabId, events: [entry], next_cursor: observation.eventCursor,
        document_epoch: observation.documentEpoch, semantic_revision: observation.semanticRevision,
      });
    });

    // 将一次真实用户输入记成一个短暂、单次消费的 popup activation。
    // 不能只靠 mouseDown：键盘 Enter/Space 激活链接也会触发 target=_blank。
    // 不设定长寿命 epoch；Chromium 的 transient activation 约 5 秒后过期，
    // 且 window.open 会消费它。过期后必须回到"没有当前手势"状态，不能误伤
    // 后续由页面定时器/异步逻辑发起的弹窗。
    const armPopupGesture = () => {
      self._gesture.set(tabId, {
        used: false,
        expiresAt: Date.now() + WINDOW_OPEN_GESTURE_TTL_MS,
      });
    };
    view.webContents.on('input-event', (_e, inputEvent) => {
      if (inputEvent && inputEvent.type === 'mouseDown') armPopupGesture();
    });
    view.webContents.on('before-input-event', (_e, input) => {
      if (!input || input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing) return;
      const key = String(input.key || '');
      // 修饰键本身、Escape 和系统快捷键不会作为页面的 popup activation。
      if (!key || ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Escape'].includes(key)) return;
      if (input.control || input.alt || input.meta) return;
      armPopupGesture();
    });

    // Intercept window.open / new-window → create new tab instead
    view.webContents.setWindowOpenHandler(({ url: urlToOpen, features }) => {
      // Electron delegates every new-window decision to this handler. Match
      // Chromium's one-popup-per-transient-activation rule: allow the first
      // request from the current activation and deny any additional requests
      // until a new input event or the activation expires.
      const gesture = self._gesture.get(tabId);
      if (gesture) {
        if (gesture.expiresAt <= Date.now()) {
          self._gesture.delete(tabId);
        } else if (gesture.used) {
          return { action: 'deny' };
        } else {
          gesture.used = true;
        }
      }
      // 派生标签页跟**打开它的那一个**走：可见页里弹出来的照旧弹到人眼前
      // （浏览器惯例），后台页里弹出来的留在后台 —— agent 流程里登录/预览/
      // 下载这类弹窗极多，每弹一个就抢一次视野等于人没法用电脑。
      //
      // 归属也跟打开者走：agent 的页弹出来的子页仍然属于那个 agent，否则它会
      // 悄悄跑到"人的标签页"里，下次人清理自己的标签就把 agent 的流程删了。
      const parentGroup = self.groupOfTab(tabId);
      // 弹窗把组撑满时不能拒绝（站点的脚本在等这个窗口），只能牺牲一页：
      // 最久没用、不在人眼前、没有挂着对话框的那个。
      if (!self.canOpenInGroup(parentGroup).allowed) {
        const victim = self.pickEvictableInGroup(parentGroup, tabId);
        if (victim !== null) {
          const deadUrl = (self._getView(victim) || {}).webContents
            ? self._getView(victim).webContents.getURL() : '';
          self.evictions.push({ tab: victim, url: deadUrl, at: Date.now(), reason: 'group-full' });
          if (self.evictions.length > 20) self.evictions.shift();
          self.closeTab(victim);
        }
      }
      // 站点在 window.open 第三参数里请求的几何（width/height/left/top）以前被整份丢掉
      // —— 于是 420×520 的登录浮层长成整号标签页。判据、缺省、夹取全在纯函数里
      // （shared/popup_geometry.cjs），这里只负责"对着哪个可用区夹"。
      let popupRect = null;
      if (popupGeometry.wantsPopup(features)) {
        try { popupRect = popupGeometry.popupRect(features, self._expectedBounds(null)); }
        catch (_) { /* 内容区拿不到（窗口正在销毁）就按整号标签页处理 */ }
      }
      // 交给内核自己建这一页，然后用**它建的那一页**承载。这是 Electron 的
      // window-open 契约，也是"一个真正的页面对象"这条不变量：
      //
      //   handler 返回 allow
      //     → 内核创建 guest（browsing context / WindowProxy / opener 关系都在它身上）
      //     → 内核回调 createWindow(options)，`options.webContents` **就是那个 guest**
      //     → 我们原样返回同一个对象（identity 一致），内核就不为它建窗口
      //     → 我们给这个 guest 套一层 WebContentsView 挂进自己的窗口 = 一页标签
      //
      // 三条**实测**出来的硬约束（Electron 45.5.0，见 tests / 提交说明）：
      //
      // 1) 必须返回 `options.webContents` 本身。返回自己 new 的视图会抛
      //    "Invalid webContents. Created window should be connected to webContents
      //    passed with options object." —— 旧方案（造壳窗口冒充）的红条就是它。
      //    注意 `webContents` 并不在 `BrowserWindowConstructorOptions` 类型里，
      //    它是运行时属性（实测 keys: webContents, show, width, height, webPreferences）。
      //
      // 2) 必须等这个 guest **自己的第一份真实文档提交之后**才能挂进窗口。在
      //    about:blank 阶段挂载会让 preload 永久失效（之后导航多少次都补不回来），
      //    表现就是 agent 读不了这一页的树。而老站点那句
      //    `w = window.open(''); w.location = url` 恰恰是在空文档阶段赋值的。
      //
      // 3) 给了 createWindow 之后 `did-create-window` 不再触发（文档明说），
      //    所以"别抢视野"那段连同窗口一起没有了 —— 这一页压根不是窗口。
      return {
        action: 'allow',
        // opener 关掉后这一页还在（浏览器语义）。
        outlivesOpener: true,
        overrideBrowserWindowOptions: {
          // 兜底：万一内核仍要建窗口，也不许它自己冒出来。
          show: false,
          webPreferences: {
            // sandbox 必须与 opener 一致：不一致时子页进独立进程、与 opener 没有
            // opener 关系，`window.open()` 直接返回 null（Electron 文档 window-open 节）。
            sandbox: false,
            // preload 写在这里就会落到 guest 上（实测 marker=yes）。
            preload: self._preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
          },
        },
        createWindow: (options) => {
          const guest = options && options.webContents;
          if (!guest) {
            // 时序变了（内核不再交出那一页）。如实记账，并保底交一个视图 ——
            // 宁可走一次内核报错，也不能悄悄吞掉这次打开。
            recordError('popup_no_guest_web_contents', { url: String(urlToOpen || '').slice(0, 200) });
            return createView({
              webPreferences: {
                sandbox: false,
                preload: self._preloadPath,
                contextIsolation: true,
                nodeIntegration: false,
                session: view.webContents.session,
              },
            }).webContents;
          }
          self._adoptPopupWhenDocumented({
            openerTabId: tabId,
            guest,
            // options.webPreferences is the final Electron-merged config:
            // parsed window.open features + inherited security prefs + main override.
            webPreferences: options.webPreferences,
            plannedUrl: urlToOpen,
            group: parentGroup,
            popupRect,
          });
          return guest;
        },
      };
    });

    // 可见与否由调用方决定，但**所有**标签页都挂进窗口、用 z 序决定谁在上面。
    //
    // 为什么不"不显示就不挂"（2026-10-28 实测）：没挂进窗口的视图根本
    // 没有合成表面 —— 读树/点击/输入/导航全都正常（那走的是渲染进程和 CDP 输入），
    // 但 ui.screenshot 拿到 0 字节、ui.paint_check 直接 no-frame。也就是说
    // "后台标签页"会变成一个**看不见也拍不到**的黑盒，而 agent 恰恰靠截图判断
    // "这一页到底画出什么了"。
    // 挂上去、把可见的那个置顶，就同时得到：真实表面（可截图/可自检）+ 人只看到
    // 他该看的那一页。
    // 弹窗（站点在 window.open 里写了 width/height）：请求来的矩形要在**挂视图之前**
    // 记下来 —— setActive / _layoutView 都按 _expectedBounds 摆位置，晚记一步就是先按
    // 整屏铺一次再缩回，那一下用户看得见。
    // 已经对着当前内容区夹过（setWindowOpenHandler / ai:window_open 那两条入口做的），
    // 这里只存，不再判特性 —— 判据有一份就够，两处判会判出两种结果。
    if (opts.popupRect) this._popupRects.set(tabId, opts.popupRect);

    const show = opts.show !== false;
    this._attachView(view);
    if (show || this.activeTab === null) {
      this.setActive(tabId);
    } else {
      this._layoutView(view);
      try { view.webContents.setBackgroundThrottling(false); } catch (_) { /* 老版本 */ }
      // 新挂的视图默认在最上层 —— 马上把"人该看的那一页"顶回去，否则后台新建
      // 的标签页会盖住用户正在看的页面（那就是"抢视野"的另一种形态）。
      const vis = this._getView(this.activeTab);
      if (vis) this._raiseView(vis);
    }

    // canvas 绘制记录必须在**首个真实导航之前**装好，否则页面早画完了什么都录不到。
    // 但它又必须在 setActive 之后：视图还没被加进窗口时，debugger 通道
    // 不响应（实测 Runtime.enable 直接挂死）。
    // newTab 仍同步返回 tabId（调用方依赖），导航推迟到 hook 装完；安装失败或超时
    // 也照常导航 —— 绝不能因为要录 canvas 就把 tab 卡死。
    //
    // 默认不装（见 canvas_monitor.isCanvasHookEnabled）：hook 替换的是页面可见的
    // 原生 getContext，站点一次 toString 就能发现。只有 AI_BROWSER_CANVAS_HOOK
    // 命中这个 host、或这个 tab 被 ui.canvas_configure 显式点名过，才付这个代价。
    if (this._canvasHookWanted(tabId, url)) {
      // CDP 的 await 命令在页面加载**之后**才可用（刚创建的 tab 上会挂死），
      // 所以装 hook 的时机放在首次加载完成。代价是首屏已经画完的内容拿不回来
      // （configure({reload:true}) 可以补齐）。
      const install = () => { this._ensureCanvasHook(tabId, view).catch(() => false); };
      view.webContents.once('did-finish-load', install);
    }
    const wc0 = view.webContents;
    const targetUrl = url || null;
    if (wc0 && !wc0.isDestroyed()) {
      // "发起这一页的第一次真实导航"的唯一出口。
      // 有没有垫片等待都只走这里：loading / pending / settle 只在一处写，
      // 不存在"占位页那条路比 navigate() 少一个出口"的分叉。
      const beginNav = () => {
        if (!wc0 || wc0.isDestroyed()) return;
        if (!targetUrl) {
          // 普通空白标签也必须提交 about:blank：仅仅把 URL/state 留在初始值，
          // 不会启动 renderer 主线程，preload/CDP evaluate/getTree 都无从运行。
          // window.open("") 的 externalNav 分支不经过 beginNav，继续由 opener 赋 location。
          this._tabNavState.set(tabId, 'blank');
          wc0.loadURL('about:blank').catch(() => {});
          return;
        }
        this._tabNavState.set(tabId, 'loading');
        this._pendingNavUrl.set(tabId, targetUrl);
        this._initialNavigationTabs.set(tabId, targetUrl);
        // 三个出口，和 navigate() 对称：did-finish-load / did-fail-load / 超时兜底。
        // 每个出口先确认"这一发还是我的导航"：被后来的导航盖掉时不能替它改状态。
        const settle = () => {
          if (this._pendingNavUrl.get(tabId) !== targetUrl) return;
          this._pendingNavUrl.delete(tabId);
          if (this._initialNavigationTabs.get(tabId) === targetUrl) this._initialNavigationTabs.delete(tabId);
          if (this._tabNavState.get(tabId) === 'loading') this._tabNavState.set(tabId, 'ready');
        };
        wc0.once('did-finish-load', settle);
        wc0.once('did-fail-load', settle);
        const fallback = setTimeout(settle, 20000);
        if (fallback.unref) fallback.unref();
        wc0.loadURL(targetUrl).catch(() => {});
      };

      if (opts.externalNav && opts.navDone) {
        // 这一页的文档**已经提交**（window.open 那条路：内核把页建好、导航已经发生）。
        // 状态照它此刻的真实情况定：还在加载就等它自己收尾，已经完事就是 ready。
        // 不 loadURL（导航两遍），也不挂一次"可能已经过去"的 did-finish-load 去猜。
        if (wc0.isLoading()) {
          this._tabNavState.set(tabId, 'loading');
          const settleDone = () => {
            if (this._tabNavState.get(tabId) === 'loading') this._tabNavState.set(tabId, 'ready');
          };
          wc0.once('did-finish-load', settleDone);
          wc0.once('did-fail-load', settleDone);
        } else {
          this._tabNavState.set(tabId, 'ready');
        }
      } else if (opts.externalNav) {
        // 这一页的导航**由内核发起**（createWindow 返回的 webContents 就是它）。
        // Electron 会把目标地址 load 进去；我们再发一次 loadURL 就是导航两遍。
        // 所以这里只把状态机摆好，出口和 navigate() 对称。
        //
        // url 为空时是站点的老写法 `w = window.open(""); w.location = url`：
        // 内核先给 about:blank，真实导航由页面那次赋值触发 —— 状态等它。
        this._tabNavState.set(tabId, targetUrl ? 'loading' : 'blank');
        if (targetUrl) {
          this._pendingNavUrl.set(tabId, targetUrl);
          const settle = () => {
            if (this._pendingNavUrl.get(tabId) !== targetUrl) return;
            this._pendingNavUrl.delete(tabId);
            if (this._tabNavState.get(tabId) === 'loading') this._tabNavState.set(tabId, 'ready');
          };
          wc0.once('did-finish-load', settle);
          wc0.once('did-fail-load', settle);
          const fallback = setTimeout(settle, 20000);
          if (fallback.unref) fallback.unref();
        } else {
          // 站点赋值 location 之后这一页才真正加载；第一次 did-finish-load
          // 可能就是 about:blank，也可能是目标页，都算"这一页已经能看了"。
          wc0.once('did-finish-load', () => {
            if (this._tabNavState.get(tabId) === 'blank') this._tabNavState.set(tabId, 'ready');
          });
        }
      } else {
        // 直接导航。旧实现无条件走"占位页 → did-finish-load → 真实导航"：一次
        // 点击多出两份文档、两次可感知的切换，地址栏先变成目标、画面还停在旧页，
        // 用户看到的就是"打开一个网站，先跳到咱们的加载页，又跳回百度"
        // （2026-12-05 用户报）。活动页还没画出第一帧的那段空白由不透明背板兜底
        // （见 setBackdropView），绝不会露出别的标签页。
        beginNav();
      }
    }

    // ⚠️ 导航事件**不挂任何重绘**（2026-10-25 修）。
    //
    // 历史：这条钩子是为了对付"页面已导航但窗口还显示旧画面"，手段是
    // removeChildView + addChildView（后来换成 invalidate）。但两者都有代价：
    // remove/add 会闪一帧白；invalidate() 更麻烦 —— 它强制整页重新栅格化，
    // 而在导航刚开始的那一刻，图层的尺寸还是初始值，于是合成器会先把新页面画进
    // 一个小尺寸 surface 再缩放显示：用户看到的就是"先缩成左上角一小块，闪一下，
    // 然后正常"（2026-10-25 用户报"刷新 baidu 总是一闪一闪"）。
    //
    // 现代 Chromium 在正常情况下不会留旧画面；真留住了也有兜底：
    //   - 白屏/缩放自检（_auditPaint）会判 scale-mismatch 并**定向**重绘
    //   - ui.repaint 显式重绘
    //   - 几何变化由 afterGeometryChange 负责收敛
    // 所以这里什么都不挂。回归：npm run layout 的 G5 断言"一次导航不引发任何重绘"。

    this._attachLoadFailureHooks(tabId, view);
    // "画出来了没有"只能主动看（没有对应事件），"渲染进程崩了"要自己救
    // （以前只打一行日志，用户看到的是永久白屏）。
    this._attachPaintHook(tabId, view);
    this._attachCrashRecovery(tabId, view);
    // 对话框盯梢要"渲染器就绪"那一刻才补得上（attach 时往往还太早）—— 钩子挂在
    // dom-ready / did-navigate 上，见 _attachDialogWatchHook。
    this._attachDialogWatchHook(tabId, view);
    if (typeof this.onTabCreated === 'function') {
      try { this.onTabCreated(tabId); } catch (_) { /* UI 刷新失败不能回滚标签页创建 */ }
    }
    return tabId;
  }

  /**
   * 导航失败 → 显示我们自己的错误页，而不是 Chromium 的 chrome-error:// 空白页。
   *
   * 为什么必须有：实测（2026-10-14）断网后 ui.navigate 到一个不存在的站点，
   * 页面停在 chrome-error://chromewebdata/，document.body 长度 0、
   * 截图 15KB（正常渲染 220KB），**白屏 8 秒不恢复、页面上零个字的提示**。
   * 这正是用户报的"打开 ai-browser 白屏"：不是启动 bug，是连接失败后
   * 浏览器给了一个空白文档，而我们对这个事件零监听。
   *
   * 不替换成错误页的话，人（产品承诺人可以随时手动介入）看到一块白，
   * agent（ui.get_tree）也读不到任何东西 —— 两头都瞎。
   *
   * 只处理 isMainFrame 的失败：子资源（图片/字体/JS）加载失败太常见，
   * 不该把整个页面换成错误页。aborted 是页面自己取消的请求（通常是正常的
   * 跳转竞态），也不算失败。
   */
  /**
   * 这次失败值不值得"降级成 http 再试一次"。值得就返回要重试的地址（并记账），
   * 否则返回 null。
   *
   * 三条判据缺一不可：https、连接层错误、这个 (tab, 地址) 还没降级过。
   * 用 `AI_BROWSER_HTTPS_FALLBACK=0` 可以整体关掉（诊断"到底是不是这条路径"时用）。
   */
  _httpFallbackUrl(tabId, rawUrl, errorCode) {
    if (process.env.AI_BROWSER_HTTPS_FALLBACK === '0') return null;
    const url = String(rawUrl || '');
    const httpUrl = placeholder.httpFallbackOf(url);
    if (!httpUrl) return null;
    if (!HTTP_FALLBACK_CODES.has(Number(errorCode))) return null;
    let tried = this._httpFallbackTried.get(tabId);
    if (!tried) { tried = new Set(); this._httpFallbackTried.set(tabId, tried); }
    if (tried.has(url)) return null;
    tried.add(url);
    if (tried.size > 20) tried.delete(tried.values().next().value);
    return httpUrl;
  }

  _attachLoadFailureHooks(tabId, view) {
    if (!view || !view.webContents || view.webContents.isDestroyed()) return;
    if (!this._failureHooked) this._failureHooked = new WeakSet();
    if (this._failureHooked.has(view.webContents)) return;
    this._failureHooked.add(view.webContents);

    view.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      // -3 = ERR_ABORTED：页面自己取消的请求，通常是导航竞态，不是真的失败。
      if (errorCode === -3) return;

      // https 连不上时先降级成 http 再试一次（同一个 tab，不新开页）。
      //
      // 为什么：国内不少政务/行业站点只有 80 端口，而搜索结果的链接是 https ——
      // Chromium 只会给一个 ERR_CONNECTION_TIMED_OUT，人就卡在错误页（2026-12-05
      // 用户报的"陕西省专业技术人员继续教育网打不开"：443 没有人听，80 是 200）。
      // 这与 Chrome 的 HTTPS-First 行为一致：https 连不上 → 回落到 http，并告知。
      const httpRetry = this._httpFallbackUrl(tabId, validatedURL, errorCode);
      if (httpRetry) {
        recordError('https_fallback', {
          tab: tabId, from: String(validatedURL || ''), to: httpRetry, error_code: errorCode,
        });
        this._broadcast('https_fallback', {
          tab: tabId, from: String(validatedURL || ''), to: httpRetry,
          error_code: errorCode, error: String(errorDescription || ''),
        });
        try {
          if (typeof this._onHttpsFallback === 'function') {
            this._onHttpsFallback({ tab: tabId, from: String(validatedURL || ''), to: httpRetry });
          }
        } catch (_) { /* 提示失败不影响重试 */ }
        try {
          view.webContents.loadURL(httpRetry);
        } catch (_) { /* 连重试都发不出去：落到下面的错误页 */ }
        return;
      }
      // 防重入：错误页自己加载失败时不要无限套娃。
      // 用普通 Set 而不是 WeakSet —— tabId 是整数，WeakSet.add(整数) 会抛
      // "Invalid value used in weak set"，而那行异常会从 Electron 的事件回调里
      // 冒出去，把 loadURL 的 Promise 一起挂死（实测：navigate 到不通的端口，
      // WS 请求 10s 不返回、页面停在 chrome-error:// 白屏）。
      if (!this._failureGuard) this._failureGuard = new Set();
      if (this._failureGuard.has(tabId)) return;
      this._failureGuard.add(tabId);

      let pagePath = null;
      try {
        pagePath = path.join(__dirname, '../renderer/error_page.html');
      } catch (_) { return; }

      const target = placeholder.fileUrlWithQuery(pagePath, {
        url: String(validatedURL || ''),
        code: String(errorCode),
        text: String(errorDescription || ''),
      });

      // 记下"这个地址刚失败过"。
      //
      // 为什么必须单独记（2026-11-29，用 ui.history 读真栈得出的结论）：
      // Chromium 会把失败的那一发留在历史里，条目 url 就是**原始地址**；
      // 我们再把错误页 loadURL 进去，一次失败就让栈多出两条：
      //   3  http://127.0.0.1:59999/        ← 失败导航自己占的
      //   4  file:///…/error_page.html?…    ← 我们追加的
      // 而 Electron 既没有"删除某条历史"的 API，`loadURL(url,{replace:true})`
      // 对失败条目也**不生效**（实测：fail_snapshot 里 replace=true，栈里照样
      // 多一条）。所以只能在返回时把这两条跳过 —— 见 back()。
      try {
        let failed = this._failedNav.get(tabId);
        if (!failed) { failed = new Set(); this._failedNav.set(tabId, failed); }
        if (validatedURL) failed.add(String(validatedURL));
        // 上限 50：一张页反复失败会往里灌，但"跳过"这件事只需要最近的一批
        if (failed.size > 50) failed.delete(failed.values().next().value);
      } catch (_) { /* 记账失败不许影响错误页 */ }

      try {
        if (!target) throw new Error('bad page path');
        view.webContents.loadURL(target);
      } catch (e) {
        console.error('[page_manager] error page load failed:', e.message);
        this._failureGuard.delete(tabId);
        return;
      }
      // 让 agent 也能读到失败（订阅了事件的会话），而不是只有人看得到。
      this._broadcast('load_failed', {
        tab: tabId,
        url: String(validatedURL || ''),
        error_code: errorCode,
        error: String(errorDescription || ''),
      });
      // 同一件事落盘。错误页在界面上看得见，但"哪个 tab、哪个网址、错误码多少"
      // 一旦进程退出就查不回来了（load_failed 只是一次内存广播）。
      recordError('nav_fail', {
        tab: tabId,
        url: String(validatedURL || ''),
        error_code: errorCode,
        error: String(errorDescription || ''),
        error_page: 'shown',
      });
      // 错误页加载完成之后，把"失败的那一发"从历史里**真的删掉**。
      //
      // Chromium 会给失败的导航留一条目录（url 就是打不开的地址），加上我们这张
      // 错误页，一次失败让栈多两条；点返回落回前者 → 重新请求 → 又失败 → 又加一条。
      // `loadURL(url,{replace:true})` 对失败条目**不生效**（实测 fail_snapshot 里
      // replace=true，栈照样 +2），但 navigationHistory.removeEntryAtIndex() 可以删
      // （不能删当前激活的那条 —— 所以放在错误页加载完成之后做，那时激活的是错误页）。
      view.webContents.once('did-finish-load', () => {
        if (this._failureGuard) this._failureGuard.delete(tabId);
        this._dropFailedEntry(tabId, String(validatedURL || ''));
      });
    });
  }

  /**
   * Remove + re-add the view to force the compositor to paint it.
   * Safe for a non-active tab too: the view is re-added in the same position
   * (only the active view is normally attached, so re-adding an inactive one
   * would show it — guard by re-asserting the active view afterwards).
   */
  /**
   * 窗口几何变过之后调一次：重排 → 软重绘 → 160ms 后确认渲染视口真的跟上了。
   *
   * 为什么不能只 setBounds：实测（e2e/layout_ws 的 G2，2026-10-25）窗口从
   * 1280 缩到 800 之后，视图 bounds 已经是 800，但页面 `innerWidth` 还是 1280 ——
   * 也就是渲染器没接到/没应用这次尺寸变化。此时合成器会把 1280 宽的内容画进
   * 800 的框里，内容整体缩小或错位；等它某一刻突然追上，就是用户说的
   * "一闪一闪、大一下小一下"。
   * 确认的方式和判定口径一致：innerWidth 必须等于视图宽度。不等就做一次 hard
   * 重绘（1px 微调会强制 Chromium 重算 surface 与布局）—— 这时代价是值得的，
   * 因为画面本来就是错的。
   */
  afterGeometryChange() {
    const tid = this.activeTab;
    const view = this._getView(tid);
    if (!view || !view.webContents || view.webContents.isDestroyed()) return;
    try { this._layoutView(view); } catch (_) { return; }
    this._forceRepaint(view);           // soft：不可见
    const timer = setTimeout(async () => {
      try {
        const v = this._getView(tid);
        if (!v || !v.webContents || v.webContents.isDestroyed()) return;
        const b = v.getBounds();
        const raw = await withDeadline(this.evaluate('(function(){return String(window.innerWidth);})()', tid), 1500, 'geom_iw');
        const iw = Number((raw && typeof raw === 'object' && 'value' in raw) ? raw.value : raw) || 0;
        if (iw > 0 && b.width > 0 && Math.abs(iw - b.width) > 2) {
          recordError('layout_mismatch', {
            tab: tid, phase: 'after-resize',
            expected: { width: b.width }, actual: { innerWidth: iw },
          });
          this._forceRepaint(v, { hard: true });
        }
      } catch (_) { /* renderer 正在忙/已销毁：下一次 resize 会再来一次 */ }
    }, 160);
    if (timer.unref) timer.unref();
  }

  /**
   * 让合成器重新画一次，分两档。
   *
   * soft（默认）：只 webContents.invalidate() —— 不改几何、不重排、不可见。
   * hard：额外做 1px 微调（width+1 再 width），因为**只有尺寸变化才会让 surface
   *       重新栅格化**（尺寸不变时 setBounds 被 Chromium 直接忽略）。
   *
   * 为什么要分档（2026-10-25 用户报"一闪一闪、大一下小一下"）：
   * 1px 微调必然触发两次重排，文字会肉眼可见地跳一下；再叠 removeChildView /
   * addChildView 还会闪一帧白。把这套放在"每次导航完成 / 每次窗口焦点变化"
   * 这种高频路径上，就变成了用户看到的抽搐。
   * 所以高频路径一律 soft；只有"确认 surface 尺寸脱节"（scale-mismatch、白屏阶梯）
   * 才付 hard 的代价。
   *
   * 也不再 remove/add：那是过去没有 invalidate 时的唯一手段，代价是闪一帧白，
   * 而现在 invalidate 覆盖了它的作用。
   */
  _forceRepaint(view, opts = {}) {
    const hard = opts && opts.hard === true;
    const tabId = this._tabIdOfView(view);
    if (tabId === null) return false;
    const wc = view.webContents;
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return false;
    try {
      wc.invalidate();
    } catch (e) {
      return false;
    }
    // Cumulative counter, reported by ui.repaint / ui.window_bounds. Not just a
    // debug aid: it is the only externally observable proof that a repaint
    // actually happened, and (for hard) that no geometry nudge leaked into a
    // hot path.
    this._repaintCount = (this._repaintCount || 0) + 1;
    if (!hard) return true;
    try {
      const b = view.getBounds();
      view.setBounds({ ...b, width: b.width + 1 });
      view.setBounds(b);
      this._hardRepaintCount = (this._hardRepaintCount || 0) + 1;
    } catch (e2) { /* 视图正在销毁 */ }
    return true;
  }

  _tabIdOfView(view) {
    for (const [id, v] of this.tabs) if (v === view) return id;
    return null;
  }

  // === 白屏自检 ==============================================================
  //
  // 为什么这一层以前不存在，而它必须存在：
  //   "网络失败"有 did-fail-load（→ 错误页），"渲染进程死了"有 render-process-gone，
  //   但**"页面加载成功、DOM 也有内容、屏幕上却是纯白"**这一类没有任何事件。
  //   它是唯一一种"所有回调都成功"的失败形态，所以只能靠主动看一眼画面。
  //   2026-10-25 用户报"打开了百度有时候是纯白屏"就是这一类 —— 当时工具侧
  //   （evaluate / get_tree / screenshot）全都读得到内容，等于集体失明。
  //
  // 观测口径写在 shared/blank_page.cjs：白度 + 唯一色数 + DOM 事实，三者一起判。

  /** 页面自述的事实：有多少字、多少个节点、到哪一步了。 */
  static PAINT_DOM_JS =
    '(function(){var b=document.body,d=document.documentElement;' +
    'var t=b?(b.innerText||b.textContent||""):"";' +
    'return JSON.stringify({' +
    'text_len:t.replace(/\\s+/g," ").trim().length,' +
    'nodes:document.querySelectorAll("*").length,' +
    'ready_state:document.readyState,' +
    // 渲染口径的三个数：布局视口宽高 + 设备像素比。它们是"窗口几何 vs 实际渲染"
    // 对不上的唯一证据 —— 视图 bounds 1300 而 innerWidth 325，说明页面被按 1/4
    // 缩放渲染（2026-10-25 用户截图那种"内容缩在左上角"就属于这一类）。
    'iw:window.innerWidth,ih:window.innerHeight,dpr:window.devicePixelRatio,' +
    'url:location.href});})()';

  /**
   * 看一眼这个 tab 现在到底画出来了没有（只读，不改任何东西）。
   *
   * 两个数据源，缺一不可：
   *   1. 位图 —— webContents.capturePage()，走 view 自己的 surface，和用户截图同源。
   *      缩到 240px 宽再统计：判"是不是白"不需要细节，缩图把统计开销从 ~3.5M 像素
   *      降到 ~5 万，单次自检从几十毫秒降到个位数。
   *   2. DOM 事实 —— 有文字/有节点却纯白，才是缺陷；本来就空的页纯白是正确的。
   *
   * @returns {Promise<{ok:boolean, tab:number, blank:boolean, verdict:string,
   *   reason:string, white_ratio?:number, unique?:number, dom?:object,
   *   bounds?:object, layout_ok?:boolean, ms?:number, error?:string}>}
   */
  async paintCheck(tabId) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { ok: false, error: 'no-such-tab', tab: tid };
    // ⚠️ 视图失效（webContents 悬空/destroyed）以前直接 `return {ok:false, error:'tab-destroyed'}`
    // —— 而 _auditPaintNow 对 !ok 直接返回，等于**放弃自救**：渲染进程死后用户看到
    // 永久白屏，日志里却什么都没有（2026-10-30 白屏盲区）。现在把它作为可判定的
    // view-dead 结论返回，交给 _auditPaintNow 的重建分支处理。
    if (!isAlive(view)) {
      const rec = {
        ok: true, tab: tid, blank: true, verdict: 'view-dead',
        reason: 'view has no usable webContents (' + liveness(view) + ') — renderer is gone',
        view_liveness: liveness(view),
      };
      this._paintState.set(tid, { ...rec, at: Date.now(), action: 'none' });
      return rec;
    }
    const wc = view.webContents;
    const startedAt = Date.now();

    let bounds = null;
    try { bounds = view.getBounds(); } catch (_) { /* 视图正在销毁 */ }

    // 布局是否占了该占的地方。压在 0 高/0 宽上时页面"白"不是内容问题，
    // 是没人给它地方画 —— 这两种在截图上长得一样，必须靠几何量分开。
    let expected = null;
    let layoutOk = null;
    try {
      // 问 _expectedBounds，不是"整号内容区"：弹窗的"该占的地方"就是它请求的那块，
      // 拿全屏尺寸判它，每一个弹窗都会被记成 layout_mismatch。
      const exp = this._expectedBounds(tid);
      expected = { width: exp.width, height: exp.height };
      if (bounds) {
        // 整号页面允许"至少铺满"（宽度可能因夹取略大）；弹窗必须**正好**是那一块 ——
        // 它变宽了就是"又被谁纠正回整屏"，那正是本条判据要能看见的事。
        const popup = this._popupRects.has(tid);
        layoutOk = popup
          ? Math.abs(bounds.width - exp.width) <= 2 && Math.abs(bounds.height - exp.height) <= 2
          : bounds.width >= exp.width - 2 && Math.abs(bounds.height - exp.height) <= 2;
      }
    } catch (_) { /* 窗口已销毁 */ }

    let dom = { text_len: 0, nodes: 0, ready_state: '' };
    try {
      const raw = await withDeadline(this.evaluate(PageManager.PAINT_DOM_JS, tid), 2000, 'paint_dom');
      const s = (raw && typeof raw === 'object' && 'value' in raw) ? raw.value : raw;
      const parsed = typeof s === 'string' ? JSON.parse(s) : null;
      if (parsed) dom = parsed;
    } catch (_) {
      // 读不到 DOM 事实（渲染器卡住/正在崩溃）。继续往下走：宁可只用位图判，
      // 也不要因为"诊断都失败了"就跳过诊断本身。
    }

    let stats = null;
    let frameError = null;
    try {
      // 位图来源，优先级从"最不容易打扰合成器"往下排：
      //
      // 1) webContents.capturePage() —— 不碰 CDP 的 Page 域、没有 capture 模式，
      //    只是把视图自己的 surface 拷一份。窗口被别的窗口盖住时会返回空图
      //    （isEmpty()），这时跳过、交给下一档，绝不据此判"页面是白的"。
      // 2) CDP Page.captureScreenshot，**不带 clip / scale**。
      //
      // ⚠️ 2026-10-25 血泪：这里原本是
      //     clip: {x:0,y:0,width:w,height:h, scale:0.25}
      // 图省事把统计用的图直接缩到 1/4。带 clip.scale 的截图会让 Chromium
      // **按该比例临时重建 surface**；自检又恰好在 did-finish-load+450ms 跑，
      // 那几十毫秒里窗口往往正在重新合成，于是把这张 1/4 的图贴上去 1–3 帧，
      // 用户看到的就是"每次加载先小一下再恢复"。实测抓到的那一帧内容宽度
      // 正好是 25%，与 clip.scale 一致。
      // 结论：**缩放只许在我们自己这边做**（nativeImage.resize），不许交给合成器。
      try {
        const img0 = await withDeadline(wc.capturePage(), 3000, 'capturePage');
        if (img0 && typeof img0.isEmpty === 'function' && !img0.isEmpty()) {
          const small0 = img0.resize({ width: 240 });
          stats = blankPage.statsFromBitmap(small0.toBitmap());
        }
      } catch (_) { /* 视图被遮挡/正在销毁：交给 CDP 档 */ }
      if (!stats) {
        const shot = await withDeadline(
          (() => {
            this._ensureCdp(tid, view, 'Page');
            return view.webContents.debugger.sendCommand('Page.captureScreenshot', {
              format: 'jpeg',
              quality: 70,
              fromSurface: true,
            });
          })(),
          5000, 'paint_shot'
        ).catch(() => null);
        if (shot && shot.data) {
          const img = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'));
          if (img && !img.isEmpty()) {
            const small = img.resize({ width: 240 });
            stats = blankPage.statsFromBitmap(small.toBitmap());
          }
        }
      }
    } catch (e) {
      frameError = e && e.message ? e.message : String(e);
    }

    // view_alive 让 classifyPaint 能把"截图为空"分成两种：视图真死（view-dead，要救）
    // 和只是被遮挡/隐藏（no-frame，不动）。这里 isAlive 一定为 true（开头已挡掉死视图），
    // 传它是为了口径统一 + 未来若读取路径变化时仍正确。
    let cls = blankPage.classifyPaint({ stats, dom, bounds, view_alive: isAlive(view) });
    // 渲染口径与视图几何必须相等。不等只有两种原因：用户主动缩放（合法）或
    // **合成器把旧尺寸的 surface 缩进了新 bounds**（就是"内容缩成左上角一小块"）。
    // 用 zoomFactor 把两者分开：页面缩放有明确的 zoom 值，surface 脱节时 zoom 仍是 1。
    let zoom = null;
    try { zoom = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() : null; } catch (_) {}
    let iw = Number(dom && dom.iw) || 0;
    let mismatched = bounds && bounds.width > 0 && iw > 0 && Math.abs(iw - bounds.width) > 2
      && (zoom === null || Math.abs(zoom - 1) < 0.01);
    if (mismatched) {
      // 刚 resize 完的那一两帧里 innerWidth 会短暂滞后（布局还没跟上新尺寸），
      // 直接判 scale-mismatch 就会误触发 hard 重绘 —— 而 hard 会重排两次，
      // 用户看到的就是"大一下小一下"（2026-10-25 真机就这么抖的）。
      // 所以等 120ms 再读一次：还是不一致才算 surface 真的脱节。
      await new Promise((r) => { const t = setTimeout(r, 120); if (t.unref) t.unref(); });
      let iw2 = 0;
      try {
        const raw2 = await withDeadline(this.evaluate(PageManager.PAINT_DOM_JS, tid), 2000, 'paint_dom2');
        const s2 = (raw2 && typeof raw2 === 'object' && 'value' in raw2) ? raw2.value : raw2;
        const parsed2 = typeof s2 === 'string' ? JSON.parse(s2) : null;
        iw2 = Number(parsed2 && parsed2.iw) || 0;
      } catch (_) { /* 读不到就按原判断 */ }
      if (iw2 > 0) {
        if (Math.abs(iw2 - bounds.width) <= 2) mismatched = false;
        else iw = iw2;
      }
    }
    if (mismatched) {
      cls = {
        verdict: 'scale-mismatch',
        blank: cls.blank,
        reason: `page lays out at ${iw}px but the view is ${bounds.width}px wide (zoom=${zoom})`
          + ' — the compositor is drawing a stale surface',
      };
    }
    // 还在"正在打开…"占位页（file:///…/loading.html?url=…）上：真实导航排在建
    // 垫片之后，还没开始。这时既不是白屏也不是就绪 —— 报 not-ready 才会让调用方
    // "等一会儿"而不是"这页坏了"。这个状态在 new_tab 回执后约 100–200ms 内可见。
    const onPlaceholder = dom && dom.url && /\/loading\.html(\?|$)/.test(String(dom.url));
    const verdict = onPlaceholder ? 'not-ready' : cls.verdict;
    const reason = onPlaceholder
      ? 'still on the loading placeholder — the real navigation has not started yet'
      : cls.reason;
    const blank = cls.blank;
    // 观测到的就是最新结论，落进 _paintState —— 否则 list_tabs 报的是"上一轮自动
    // 自检"的旧结论，和调用方刚刚 paint_check 到的结果自相矛盾。
    // no-frame 不落（那不是对页面的判断，而是我们没看见）。
    if (verdict !== 'no-frame') {
      this._paintState.set(tid, { tab: tid, blank, verdict, reason, dom, at: Date.now(), action: 'none' });
    }
    return {
      ok: true,
      tab: tid,
      blank,
      verdict,
      reason,
      ...(stats ? {
        white_ratio: Math.round(stats.white_ratio * 1000) / 1000,
        unique: stats.unique,
        ...(stats.unique_pinned ? { unique_pinned: true } : {}),
      } : {}),
      dom,
      ...(bounds ? { bounds: { width: bounds.width, height: bounds.height } } : {}),
      ...(expected ? { expected } : {}),
      ...(layoutOk !== null ? { layout_ok: layoutOk } : {}),
      ...(frameError ? { frame_error: frameError } : {}),
      ms: Date.now() - startedAt,
    };
  }

  /**
   * 布局看门狗：活动视图的几何必须等于"内容区"。
   *
   * 为什么需要它：窗口尺寸变了而视图没跟上，是**没有任何事件会报**的一类失败 ——
   * 事件只告诉你"窗口 resize 了"，不告诉你"视图还是旧尺寸"。视图比窗口大时，
   * 合成器会把那张大 surface 缩进新 bounds，表现就是"页面缩成左上角一小块、
   * 其余全白"（2026-10-25 用户截图）。此时 DOM/截图全都正常，只有窗口像素不对。
   *
   * 所以：每次自检顺手量一下几何，错了就当场纠正并落一条 layout_mismatch ——
   * 这样下次再出现，error.jsonl 里会有窗口尺寸和视图尺寸的实际数字。
   */
  _auditLayout(tabId) {
    const view = this._getView(tabId);
    if (!view || !view.webContents || view.webContents.isDestroyed()) return null;
    let expected;
    try { expected = this._expectedBounds(tabId); } catch (_) { return null; }
    let actual;
    try { actual = view.getBounds(); } catch (_) { return null; }
    if (!this._layoutIsBad(tabId, actual)) return { ok: true, expected, actual };
    // 不一致时先复核一次再动手：窗口刚变化的那一两百毫秒里，getContentBounds 与
    // 视图 bounds 会短暂对不上，此刻"纠正"等于把视图改成中间尺寸 —— 那正是
    // "页面缩成左上角一小块"的成因之一。宁可晚 120ms 修，也不要修错。
    return this._confirmAndFixLayout(tabId, expected, actual);
  }

  /**
   * 视图几何和"它该占的地方"对不上吗。
   * 整号页面历史判据是"宽度至少铺满"（略宽不算错），弹窗反过来必须**正好**是它请求
   * 的那一块：变宽就是被谁纠正回整屏了，那正是这条审计要能看见的形态。
   */
  _layoutIsBad(tabId, actual) {
    if (!actual) return false;
    let exp;
    try { exp = this._expectedBounds(tabId); } catch (_) { return false; }
    const wBad = this._popupRects.has(tabId)
      ? Math.abs(actual.width - exp.width) > 2
      : actual.width < exp.width - 2;
    return wBad || Math.abs(actual.height - exp.height) > 2
      || actual.x !== exp.x || actual.y !== exp.y;
  }

  _confirmAndFixLayout(tabId, expected, actual) {
    const view = this._getView(tabId);
    if (!view) return { ok: false, expected, actual, fixed: false };
    const t = setTimeout(() => {
      try {
        const v = this._getView(tabId);
        if (!isAlive(v)) return;
        let exp;
        try { exp = this._expectedBounds(tabId); } catch (_) { return; }
        let act;
        try { act = v.getBounds(); } catch (_) { return; }
        if (!this._layoutIsBad(tabId, act)) return;   // 只是中间态，已经自己好了
        try {
          this._layoutView(v);
          v.webContents.invalidate();
        } catch (_) { /* 视图正在销毁 */ }
        recordError('layout_mismatch', { tab: tabId, expected: exp, actual: act });
        this._broadcast('layout_mismatch', { tab: tabId, expected: exp, actual: act });
      } catch (_) { /* 忽略 */ }
    }, 120);
    if (t.unref) t.unref();
    // 只返回 deferred：真正的修正在上面的 setTimeout 里做（延迟确认，避免在窗口
    // 刚变化的中间态把视图改成错尺寸）。曾经这里 return 之后还留着一段"立即修正"
    // 的旧代码 —— 永远不可达的死代码，2026-10-30 清理。
    return { ok: false, expected, actual, fixed: 'deferred' };
  }

  /**
   * 排一次自检。合并连发的导航事件；只对**活动** tab 做 —— 后台 tab 不在屏幕上，
   * 它"白不白"没有用户可见的后果，为它反复 capturePage 只是白烧 CPU。
   */
  _schedulePaintAudit(tabId, delay = 450) {
    if (!this._paintAuditEnabled) return;
    if (tabId !== this.activeTab) return;
    // 窗口不可见（隐藏/最小化/后台运行）时**不做**判定：这时"屏幕上有没有画出来"
    // 没有观测意义，取帧拿到的要不是空的、要不是陈旧的，而阶梯会据此 reload ——
    // 那是自己制造的一场重载风暴（后台 agent 每加载一页就刷一次）。
    // 人把窗口点开时由 ui.window{visible:true} 走 afterShowRelayout + 一次自检。
    if (!this._windowVisible()) return;
    const prev = this._paintTimers.get(tabId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this._paintTimers.delete(tabId);
      this._auditPaint(tabId).catch(() => {});
    }, delay);
    if (t && typeof t.unref === 'function') t.unref();
    this._paintTimers.set(tabId, t);
  }

  /**
   * 自检入口。合并并发调用：**同一 tab 同时只跑一轮**，后来的调用者拿到正在跑的那一轮。
   *
   * 为什么不是"发现已在跑就返回 null"：自动自检（did-finish-load 后 450ms）和
   * 调用方的 ui.paint_check{heal:true} 很容易撞在一起，返回 null 会让调用方
   * 拿到一个"什么都没有"的结论，然后自己猜。共享同一个 Promise 才是对的。
   */
  async _auditPaint(tabId) {
    if (!this._paintAuditEnabled) return null;
    const inflight = this._paintAuditInflight.get(tabId);
    if (inflight) return inflight;
    let p;
    p = this._auditPaintNow(tabId).finally(() => {
      if (this._paintAuditInflight.get(tabId) === p) this._paintAuditInflight.delete(tabId);
    });
    this._paintAuditInflight.set(tabId, p);
    return p;
  }

  /**
   * 自检 + 按阶梯自救（真正的执行体，递归时直接调它，避免绕回合并逻辑死等自己）。
   *
   * 阶梯（见 blank_page.decidePaintAction）：repaint → reload → give-up。
   * 有上限是硬要求：CSS 自己把文字刷成白色的页面，reload 一万次也还是白，
   * 而无限重试会变成一个看不见的死循环（CPU 烧着、页面反复重载、用户看到的仍是白屏，
   * 而且没有任何地方说过"我试过了、没用"）。
   */
  async _auditPaintNow(tabId) {
    {
      // 先量几何再量画面：视图没跟上窗口时，像素判定的意义有限（看到的是一张
      // 被缩放的旧 surface），而且这个错误必须先修，否则后面的重画都白做。
      this._auditLayout(tabId);
      const res = await this.paintCheck(tabId);
      if (!res.ok) return res;
      const steps = this._paintSteps.get(tabId) || 0;
      const action = blankPage.decidePaintAction({ verdict: res.verdict, steps });
      const rec = { ...res, action, at: Date.now() };
      this._paintState.set(tabId, rec);

      if (action === 'none') return rec;

      const view = this._getView(tabId);

      // view-dead：视图的 webContents 已悬空/销毁。reload() 对它还活着（进程崩溃但
      // wc 对象还在）的情形有效；对真正悬空（wc === undefined）的情形无效 —— 那种
      // 情况下**不盲目重建整个 tab**（会丢导航历史/分组/登录态，代价远大于收益，
      // 用户的页面不是我们的重建试验场），而是如实上报 paint_blank 让人可见。
      // 无论哪种，都只走一次，绝不成死循环（decidePaintAction 对 view-dead 只有
      // reload → give-up 两级）。
      if (res.verdict === 'view-dead') {
        const why = liveness(view);
        recordError('paint_view_dead', { tab: tabId, liveness: why, steps });
        if (action === 'reload' && isAlive(view)) {
          this._paintSteps.set(tabId, steps + 1);
          this._paintSelfReload.add(tabId);
          try {
            view.webContents.reload();
            await this._waitFinishLoad(tabId, 10000);
            await new Promise((r) => { const t = setTimeout(r, 450); if (t.unref) t.unref(); });
            return this._auditPaintNow(tabId);
          } catch (_) {
            this._paintSelfReload.delete(tabId);
          }
        }
        // 悬空或 reload 无效 → give-up，广播出去让人知道（不再静默放过白屏）。
        const info = { tab: tabId, verdict: 'view-dead', liveness: why, attempts: steps,
          reason: res.reason, note: 'view cannot be repainted; renderer may need the tab reopened' };
        this._paintState.set(tabId, { ...res, action: 'give-up', at: Date.now() });
        recordError('paint_blank', info);
        this._broadcast('paint_blank', info);
        return { ...rec, action: 'give-up' };
      }

      if (!view || !isAlive(view)) return rec;
      if (action === 'repaint') {
        this._paintSteps.set(tabId, steps + 1);
        // 这里必须 hard：被判成白屏/scale-mismatch 时，surface 很可能就是旧尺寸，
        // 只 invalidate 不会重新栅格化。用户已经看到坏画面了，1px 重排的代价无所谓。
        this._forceRepaint(view, { hard: true });
        await new Promise((r) => { const t = setTimeout(r, 320); if (t.unref) t.unref(); });
        return this._auditPaintNow(tabId);
      }
      if (action === 'reload') {
        this._paintSteps.set(tabId, steps + 1);
        this._paintSelfReload.add(tabId);
        try {
          view.webContents.reload();
        } catch (e) {
          this._paintSelfReload.delete(tabId);
          return rec;
        }
        await this._waitFinishLoad(tabId, 10000);
        await new Promise((r) => { const t = setTimeout(r, 450); if (t.unref) t.unref(); });
        return this._auditPaintNow(tabId);
      }
      // give-up：救不动就如实上报。这是唯一能让人知道"白屏是真的、重试没用"的地方。
      const info = {
        tab: tabId,
        url: res.dom && res.dom.url,
        verdict: res.verdict,
        reason: res.reason,
        white_ratio: res.white_ratio,
        unique: res.unique,
        attempts: steps,
      };
      recordError('paint_blank', info);
      this._broadcast('paint_blank', info);
      return rec;
    }
  }

  /** 等到 did-finish-load（或超时）。只用于自救后的确认，不影响导航本身。 */
  _waitFinishLoad(tabId, timeoutMs) {
    const view = this._getView(tabId);
    if (!view || !view.webContents || view.webContents.isDestroyed()) return Promise.resolve(false);
    const wc = view.webContents;
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { wc.removeListener('did-finish-load', onLoad); } catch (_) {}
        clearTimeout(timer);
        resolve(ok);
      };
      const onLoad = () => finish(true);
      wc.once('did-finish-load', onLoad);
      const timer = setTimeout(() => finish(false), timeoutMs);
      if (timer.unref) timer.unref();
    });
  }

  /**
   * 给一个 tab 挂上自检钩子（幂等）。
   *
   * 为什么是 did-finish-load + dom-ready 两条：did-finish-load 在长轮询/SPA 上可能
   * 迟迟不来（那正是首屏白最久的时候），dom-ready 是更早的第二落点。两次都被
   * _schedulePaintAudit 按 tab 合并，不会真的跑两遍。
   */
  _attachPaintHook(tabId, view) {
    if (!this._paintAuditEnabled) return;
    if (!view || !view.webContents || view.webContents.isDestroyed()) return;
    if (!this._paintAuditHooked) this._paintAuditHooked = new WeakSet();
    if (this._paintAuditHooked.has(view)) return;
    this._paintAuditHooked.add(view);
    const onLoad = () => {
      // 自己触发的 reload 不清零补救步数 —— 否则 "reload 后还是白" 会重新从
      // repaint 开始，变成"重载 → 再重载"的无限循环。
      if (this._paintSelfReload.has(tabId)) {
        this._paintSelfReload.delete(tabId);
      } else {
        this._paintSteps.set(tabId, 0);
        this._paintState.delete(tabId);
      }
      this._schedulePaintAudit(tabId, 450);
    };
    view.webContents.on('did-finish-load', onLoad);
    view.webContents.on('dom-ready', () => this._schedulePaintAudit(tabId, 900));
  }

  /**
   * 渲染进程崩了 → 自己重载一次。
   *
   * 以前这里只有 console.error：进程崩溃后 Chromium 给窗口留一块**白**的
   * surface，事件不再来，DOM 读不到，用户看到的是永久白屏，而日志里只有一行。
   * reload 之后 Chromium 会重新拉一个渲染进程，页面照常回来。
   * 15 秒内只救一次：崩了又崩说明是死循环，重载只会让人反复看着它闪。
   */
  _attachCrashRecovery(tabId, view) {
    if (!view || !view.webContents || view.webContents.isDestroyed()) return;
    if (!this._crashHooked) this._crashHooked = new WeakSet();
    if (this._crashHooked.has(view)) return;
    this._crashHooked.add(view);
    view.webContents.on('render-process-gone', (_e, details) => {
      const reason = (details && details.reason) || 'unknown';
      const exitCode = details && details.exitCode;
      let url = null;
      try { url = view.webContents.getURL(); } catch (_) {}
      recordError('render_process_gone', { tab: tabId, reason, exit_code: exitCode, url });
      this._noteRenderDeath(tabId, reason, exitCode);

      // ⚠️ 判据是"**这一页还在不在我们手里**"，不是 reason。
      //
      // 2026-11-09 事故：GPU 的 command buffer 失效（stderr:
      // `command_buffer_proxy_impl ... GPU state invalid`）之后，Chromium 把
      // 全部渲染进程按 `clean-exit`（exit_code=1）结束掉 —— 9 个标签在同一
      // 毫秒走这条路。旧代码 `if (reason === 'clean-exit') return;` 于是
      // **一个都没重载**，用户看到的是永久白屏；而 list_tabs 还报 ready、
      // paint_check 还报 blank:false（视图对象没销毁，只是渲染进程没了）。
      //
      // "真正正常的退出"只有一个特征：tab 已经被 closeTab 从 this.tabs 摘掉，
      // 或者 webContents 已销毁。剩下的都是非自愿终止，都得救。
      if (this.tabs.get(tabId) !== view) return;
      if (view.webContents.isDestroyed()) return;

      const last = this._crashReloadAt.get(tabId) || 0;
      if (Date.now() - last < 15000) return;
      this._crashReloadAt.set(tabId, Date.now());
      try {
        view.webContents.reload();
        this._broadcast('tab_recovered', { tab: tabId, reason, action: 'reload', url });
      } catch (_) { /* 视图已销毁 */ }
    });
  }

  /**
   * 记一次渲染进程退出，并在"几秒内多个一起退出"时落一条 `render_cascade` 汇总。
   *
   * 单页崩溃是常态（死法五花八门）；而**多个渲染进程在同一瞬间退出**只有一类
   * 原因 —— GPU / 网络服务这类共享子进程出问题。2026-11-09 那次只留下 19 条
   * 各自独立的 render_process_gone（还因为两处监听各记一遍而×2），最后是靠
   * stderr.log 里的 `command_buffer_proxy_impl` 才认出来是级联，而 stderr 会滚动。
   * 这里主动汇总一次，"同时死了几个、什么 reason、哪些 tab"一眼可见。
   *
   * 不参与 tab 生命周期（只有一个 3 秒窗口），所以不进 shared/tab_state.cjs。
   */
  _noteRenderDeath(tabId, reason, exitCode) {
    const now = Date.now();
    this._renderDeaths = this._renderDeaths.filter((d) => now - d.at < 3000);
    this._renderDeaths.push({ tab: tabId, at: now, reason, exit: exitCode });
    if (this._renderDeaths.length < 2 || this._cascadeTimer) return;
    // 等 1 秒再汇总：级联里后面的进程往往晚几十到几百毫秒才报，立刻落会把
    // "9 个"写成"2 个"。
    this._cascadeTimer = setTimeout(() => {
      this._cascadeTimer = null;
      const burst = this._renderDeaths.filter((d) => Date.now() - d.at < 5000);
      if (burst.length < 2) return;
      recordError('render_cascade', {
        count: burst.length,
        window_ms: 5000,
        tabs: burst.map((d) => d.tab),
        reasons: [...new Set(burst.map((d) => d.reason))],
        exit_codes: [...new Set(burst.map((d) => d.exit))],
        hint: '多个渲染进程同时退出 = 不是单页崩溃；先看 GPU / 网络服务（stderr.log 的 command_buffer_proxy_impl / network_service_instance_impl）',
      });
    }, 1000);
    if (this._cascadeTimer.unref) this._cascadeTimer.unref();
  }

  /**
   * Repaint on demand (ui.repaint). The "page shows stale content" case has
   * no observable state to detect it from — the DOM and evaluate already report
   * the NEW page while the compositor shows the OLD one — so the agent needs an
   * explicit "I know this window looks wrong, redraw it" call rather than a
   * heuristic.
   *
   * 这次调用就是全部：没有任何地方给重绘排队（曾经的 `_scheduleRepaint` /
   * `_repaintTimers` / 回执里的 `was_pending` 一起删了 —— 导航事件不挂重绘之后
   * 就没有调用方，见 newTab 里那段 2026-10-25 的注释），所以也不存在"浏览器本来
   * 就排了一次，你不用问"这种状态。要确认重绘真的发生了看 `repaint_count`。
   */
  repaint(tabId, opts = {}) {
    const tid = tabId !== undefined && tabId !== null ? tabId : this.activeTab;
    const view = this._getView(tid);
    if (!view) return { ok: false, error: 'no-such-tab', tab: tid };
    const ok = this._forceRepaint(view, { hard: opts && opts.hard === true });
    return { ok, tab: tid, was_active: tid === this.activeTab, repaint_count: this._repaintCount || 0 };
  }

  /**
   * 补一页**人的标签**（不是"随便一页"，也不是"进别人的组"）。
   *
   * 什么时候需要它：关掉一页之后，落位判据在人这边找不到任何页（人自己那排空了），
   * 即使别的组还有页。这时**不能**把人扔进 agent / 无痕组 —— 那是另一间屋子，
   * 用户明确说过"不应该跳到其它组里"。正确做法是补一页人的标签，让视野落在
   * 人自己的页面上（浏览器也都是这么做的：关掉最后一个标签等于开一个新的）。
   *
   * 只在"确实没有人页"时动手；`_closed` 之后一律不开（退出流程里拆窗口，
   * 这中间开一个 WebContents 会把收尾卡住）。
   *
   * @returns {number|null} 人页的 id
   */
  _ensureHumanTab() {
    if (this._closed) return null;
    for (const id of this.tabs.keys()) {
      if (this.groupOfTab(id) === tabGroup.HUMAN_GROUP) return id;
    }
    try {
      return this.newTab(this.homeUrl === undefined ? null : this.homeUrl);
    } catch (e) {
      // 补页失败不该让"关页"这个动作失败 —— 人已经关掉了，回执照常。
      console.error('[page_manager] ensure human tab failed:', (e && e.message) || e);
      return null;
    }
  }

  /**
   * 关掉**一整组**（人点组 pill 左侧那个 ×）。
   *
   * 两件事必须一起做对：
   *
   * 1. **不能边遍历边删**：`this.tabs` 是 Map，删掉 cur 之后 next 变成新的 cur，
   *    一组 8 页只会关掉一半（人以为关完了，其实还剩几页）。所以先收集 id。
   * 2. **落位要按"整组让位"算，不是按最后一页算**：这一组在标签条上占的位置是
   *    它**第一页**的位置；关完之后应该回到那个位置之前最近的一页，没有就看它
   *    之后最近的一页（用户 2026-12-05 口述的规则）。如果让每一页各自找"下一眼"，
   *    最后一页的落点会跟组的位置无关，看起来像随机跳。
   *
   * 中途关页时**不逐页落位**（`_batchClosing`）：那些页马上也要关，挂上视图再摘掉
   * 纯浪费，画面还会闪。关完一次性 `setActive`。
   *
   * @returns {{ closed: number, tabs: number[] }}
   */
  closeGroup(groupId) {
    const gid = String(groupId || '');
    // human 不是"组"，它没有东家可关（标签栏也不会给它画 pill）。
    if (!gid || gid === tabGroup.HUMAN_GROUP) return { closed: 0, tabs: [] };
    const order = [...this.tabs.keys()];
    const ids = order.filter((id) => this.groupOfTab(id) === gid);
    if (!ids.length) return { closed: 0, tabs: [] };
    // 整组关掉之后还剩谁：用**组的第一页**当锚点（组在标签条上的位置）。
    const remaining = order.filter((id) => ids.indexOf(id) < 0);
    // 只有"眼前这一页正在被关"才需要换视野。人在看别的页、顺手中掉一个后台组时，
    // 把视野拽走是最烦人的那种"帮我做决定"。
    const activeWasInGroup = this.activeTab !== null && this.groupOfTab(this.activeTab) === gid;
    const pick = tabActivation.nextActiveAfterClose({
      order,
      closing: ids[0],
      groupOf: (id) => this.groupOfTab(id),
      remaining,
      humanGroup: tabGroup.HUMAN_GROUP,
    });

    this._batchClosing = (this._batchClosing || 0) + 1;
    let closed = 0;
    try {
      for (const id of ids) {
        try {
          if (this.closeTab(id)) closed += 1;
        } catch (_) { /* 单页关失败不该让整组停在这里 */ }
      }
    } finally {
      this._batchClosing = Math.max(0, this._batchClosing - 1);
    }

    if (activeWasInGroup) {
      const target = pick ? pick.tab : null;
      if (target !== null && this.tabs.has(target)) this.setActive(target);
      else this._ensureHumanTab();
    } else if (this.activeTab === null) {
      // 批处理里把 activeTab 置空了（理论上只会在"关的就是眼前那页"时发生）：
      // 兜底落位，别留一个 activeTab=null 的窗口。
      const target = pick ? pick.tab : null;
      if (target !== null && this.tabs.has(target)) this.setActive(target);
      else this._ensureHumanTab();
    }
    return { closed, tabs: ids };
  }

  closeTab(tabId) {
    const view = this._getView(tabId);
    if (!view) return false;
    // 关之前的标签条顺序。关完之后这个 key 就没了，而"落位"完全取决于它在
    // 关之前的位置 —— 所以必须在这里（删除之前）取好。
    const orderBeforeClose = [...this.tabs.keys()];
    // 归属也要在删除**之前**记下来：下面 _cleanupTabResources 会把 `_tabGroup`
    // 里这个 key 清掉，之后再问 groupOfTab(tabId) 只会拿到 'human' —— 那会把
    // "组内关页"误判成"人的页关页"，落位直接跑偏（这里踩过一次）。
    const groupBeforeClose = this.groupOfTab(tabId);
    // 黑匣子：摘视图 + 销毁 webContents 是另一处"主进程动原生对象"的地方。
    const flight = flightBegin('native:closeTab', { tab: tabId });
    try {
      detach(this.window, view);
      if (view.webContents && !view.webContents.isDestroyed()) {
        // ER-010B：这里**绝不**直连 debugger.detach() —— 那会绕开 entry 的
        // ownedAttachment / 在途 attempt 规则，甚至把外部客户端 own 的会话 detach 掉。
        // CDP 清理只走唯一路径：wc.close() 触发的 destroyed → 每 entry 的
        // _onWebContentsDestroyed（真实摘监听/清账），加上下面 _cleanupTabResources
        // 的 _retireCdpEntry('tab-closed') 兜底（顺序：先原生关闭 → 后清理，与
        // 既有"副作用步骤晚于纯删除"的约定一致，无重复 detach）。
        view.webContents.close();
      }
    } finally {
      flightEnd(flight);
    }
    this.tabs.delete(tabId);
    this._forgetTab(tabId);
    // per-tab 纯容器的清理由 shared/tab_state.cjs 的 PER_TAB 表统一执行
    // （唯一清单）。这里不再逐行 delete：两处清单一定会分叉 —— Bug 5 与
    // 2026-10-30 评估各漏一次，就是这么漏的。有副作用的步骤（detach 调试器、
    // 释放抓包内存、canvas 账本）也在同一个函数里，但**晚于**纯删除。
    this._cleanupTabResources(tabId);

    if (this.activeTab === tabId || this.activeTab === null) {
      // 关掉之后落在哪一页：判据在 shared/tab_activation.cjs（有单测）。
      // 以前这里是 `this.tabs.keys().next()` —— Map 的第一个 key，也就是**最早那一页**，
      // 于是不管关哪一页都跳回 [1]（2026-12-05 用户报的）。现在按"组内前一个 →
      // 组内后一个 → 全局前一个 → 全局后一个"的顺序挑。
      const pick = this._batchClosing > 0
        // 整组在关：逐页落位没有意义（那些页马上也没了），由 closeGroup 统一落位。
        ? null
        : tabActivation.nextActiveAfterClose({
            order: orderBeforeClose,
            closing: tabId,
            // 被关的那页归属已经查不到了（见上），用删前记下的值补上。
            groupOf: (id) => (id === tabId ? groupBeforeClose : this.groupOfTab(id)),
            remaining: [...this.tabs.keys()],
            humanGroup: tabGroup.HUMAN_GROUP,
          });
      const next = pick ? pick.tab : null;
      this.activeTab = next;
      // 上面是直接改 activeTab（没走 setActive），monitor 不会自己知道；
      // 不同步的话它会一直拿已关闭的 tab 当"活跃 tab"，淘汰顺序就反了。
      this.networkMonitor.setActiveTab(this.activeTab);
      if (next !== null) {
        const nextView = this._getView(next);
        // 走 _attachView 而不是裸 contentView.addChildView：窗口正在销毁时后者会抛，
        // 而这一抛会把后面的重排、_syncMute 全跳过 —— 结果 activeTab 已经换了，
        // 视图和声音却还停在刚关掉的那一页上。
        this._attachView(nextView);
        // 置顶只能走 _raiseView（背板→活动页两层一起摆）。这里以前直接改
        // activeTab、只 attach+layout：没有背板时"摘掉最上面那张"恰好露出落位页，
        // 有背板后露出来的是背板本身 —— 关页后上一页变白屏（2026-12-05 用户报）。
        this._raiseView(nextView);
        this._layoutView(nextView);
        // Force repaint
        nextView.webContents.setBackgroundThrottling(false);
      } else if (this._batchClosing === 0) {
        // 人这边一页都没有了（别的组还有页也不进组）：补一页人的标签。
        this._ensureHumanTab();
      }
    }
    // 关掉的如果是"人眼前那一页"，activeTab 已经换人，声音的归属要跟着重算。
    this._syncMute();
    return true;
  }

  // Tear down a closed tab's network-monitoring bookkeeping:
  //  - detach that tab's shared per-tab debugger (other tabs/subscribers are
  //    unaffected — each tab owns its own webContents debugger)
  //  - drop cached request entries made on that tab
  _cleanupTabResources(tabId) {
    // 第一件事：把纯数据容器全部清掉。
    // 放在最前面是因为它是**纯删除、不会抛**，而后面几步都有副作用（detach 调试器、
    // 释放抓包内存）——万一哪一步抛了，至少 tabId 不会带着上一任的状态被复用。
    // 清单只有一份：shared/tab_state.cjs 的 PER_TAB（新增 per-tab 容器必须登记，
    // 否则 tests/test_tab_state_reset.js 的完整性闸门会红）。
    tabState.clearPerTab(this, tabId);

    // ER-010B §3A.8：detach/删除统一交给唯一退休事务 —— 监听器先摘、watch/arming
    // 按身份摘、只 detach 本进程 own 的附件；wc 还活着且有 pending attempt 时
    // entry 退休保留（绝不把 detach 当作"命令已取消"的证据）（T-ATT-29）。
    const entry = this._cdpTabs.get(tabId);
    if (entry) this._retireCdpEntry(tabId, entry, 'tab-closed');
    for (const [requestId, r] of this._networkRequestMap) {
      if (r.tabId === tabId) this._networkRequestMap.delete(requestId);
    }
    // 释放该 tab 的抓包日志与 body 内存，避免关掉的 tab 继续占着配额。
    this.networkMonitor.clearBodyFetcher(tabId);
    this.networkMonitor.clear(tabId);
    // 该 tab 上取的快照基线一并没有意义了：页面已经没了，之后拿它 diff 只会
    // 得到一堵"全变了"；而留着它则会让整份快照值一直占着内存。
    for (const [sid, s] of this._snapshots) {
      if (s.tab === tabId) this._snapshots.delete(sid);
    }
    // 下载历史属于浏览器，不属于标签页。关闭标签只解除来源 tab 的关联，
    // 不删除记录，更不删除用户已经下载的文件。
    this.downloadMonitor.clearTab(tabId);
    // tabId 会被复用，媒体文档记录跟着一起清 —— 否则新 tab 一打开就带着
    // 上一个 tab 的「下载」按钮状态（地址对不上时 recordOf 会兜住，但别依赖兜底）。
    if (this.mediaInline) this.mediaInline.forget(tabId);
    // canvas 抓取状态有自己的配额账本与 hook 句柄，需要连带释放；用 forget 而不是
    // clear —— clear 是"重记"（canvas_configure{clear:true} 用），会保留 mode/hook，
    // 关 tab 要的是连那个空壳一起删，否则 tabs Map 无界累积（没有淘汰上限）。
    this.canvasMonitor.forget(tabId);
  }

  /** 白屏相关的"值得报出去的结论"；正常页面返回 null（listTabs 不带这个字段）。 */
  _paintProblem(tabId) {
    const p = this._paintState.get(tabId);
    if (!p) return null;
    // 这四种都不是"用户可见的白屏"，不该出现在 list_tabs 里：
    //   ok / empty-legit 是正常，not-ready 是还没加载完，no-frame 是**我们自己
    //   没看到画面**（视图被销毁等）—— 把诊断失败说成页面故障，是最坏的一种谎。
    if (p.verdict === 'ok' || p.verdict === 'empty-legit' || p.verdict === 'not-ready' || p.verdict === 'no-frame') return null;
    return {
      blank: !!p.blank,
      verdict: p.verdict,
      reason: p.reason,
      action: p.action,
    };
  }

  listTabs() {
    const list = [];
    for (const [id, view] of this.tabs) {
      const gid = this.groupOfTab(id);
      const g = this.groupMeta(gid);
      const state = this._tabNavState.get(id) || 'ready';
      // url 这一列必须是**已 commit** 的地址 —— agent 拿它判断"到了没有"。把"正在
      // 请求的地址"写进 url，它会在页面还是上一页的 DOM 时就开始读树/截图。
      // 加载目标另用 pending_url 说明（判据见 pendingNavUrl）。
      // isAlive 守卫不是洁癖：视图在遍历这一圈时被销毁，getURL/getTitle 会抛，
      // 一条抛错会让整个 list_tabs 失败，等于别的 tab 也一起消失。
      const live = isAlive(view);
      // 非公共池才报 profile：公共是绝大多数，字段省下来是每次 list 的 token。
      const profile = live ? this.profileOfSession(view.webContents.session) : null;
      // 无痕组单独标记：agent 和人看到 `private:true` 才知道"关掉它就没了"。
      const isPrivate = g.kind === 'private';
      const pending = this.pendingNavUrl(id);
      list.push({
        id,
        url: live ? view.webContents.getURL() : '',
        title: live ? view.webContents.getTitle() : '',
        active: id === this.activeTab,
        // 归属：'human' = 人的页，'agent:<session>' = 某个 agent 的工作区。
        // agent 靠它判断"这一页是不是我的"，人靠它在标签栏归拢。
        group: gid,
        ...(profile && profile !== profileUtil.PUBLIC ? { profile } : {}),
        ...(isPrivate ? { private: true } : {}),
        group_label: g.label,
        ...(g.color ? { group_color: g.color } : {}),
        ...(g.capped === true && g.limit ? { group_limit: g.limit } : {}),
        ...(g.kind === 'agent' ? { group_kind: 'agent' } : {}),
        // 'pending' = 停在占位页等脚本注入（真实导航还没发起）
        // 'loading' = 真实导航已发起、还没完成 —— 这时候页面多半还是空的，
        //             是"正在打开"而不是"开错了"，等它，不要重试
        // 'blank'   = window.open("") 的占位 tab，在等站点赋 location
        // 'ready'   = 已就绪（没有记录时也按就绪处理）
        state,
        // 只有 manual 策略下才会长期存在。auto 模式下对话框在打开的瞬间就被
        // 应答了，所以正常情况这个字段不出现 —— 出现即意味着"有人需要点它"。
        ...(this._openDialogs.has(id) ? { dialog: this._openDialogs.get(id) } : {}),
        // 白屏只在与众不同时出现：正常页面不带这个字段（省 token，也不给
        // 调用方制造"每次都要判"的噪音）。出现即"这一页没画出来"。
        ...(this._paintProblem(id) ? { paint: this._paintProblem(id) } : {}),
        // 加载中时把 pending URL 也暴露给 agent，方便它判断"正在打开的是哪个地址"。
        ...(pending ? { pending_url: pending } : {}),
        // 站点用 window.open 的 width/height 请求的浮层（登录框、二维码）。带上矩形
        // 是因为它**不铺满窗口**：agent 按整屏去理解这一页就会打空。
        // 取的是视图**当前实际**的矩形，不是当初请求的那份 —— 窗口缩小后浮层被夹过，
        // 报旧数字等于让 agent 按一块已经不存在的地方行动；getBounds 也会随视图一起
        // 销毁，所以套在 live 之外再兜一层（list_tabs 不能因为一个 tab 抛错而整发失败）。
        ...(this._popupRects.has(id) ? { popup: this._livePopupRect(view) } : {}),
        // 这一页被我们按住了声音。**必须说出来**：截图里视频在动、喇叭却没声，或者人
        // 反馈"这页没声音"，唯一的判据就是这个字段，不能靠猜。没静音时不给字段。
        ...(this._mutedTabs.has(id) ? { muted: true } : {}),
      });
    }
    return list;
  }

  /**
   * 把视图挂进窗口（幂等）。所有标签页都挂着，靠 z 序决定谁可见 ——
   * 原因见 newTab 里的注释（没挂 = 没表面 = 截不到图）。
   */
  _attachView(view) {
    if (!view || !this.window) return;
    try {
      if (!isAttached(this.window, view)) {
        // 黑匣子：addChildView 是"把一个 NSView 挂进窗口"，AppKit 这边一旦拿到
        // 失效对象就是 native 段错误，JS 侧什么都记不到。
        const flight = flightBegin('native:addChildView');
        try { attach(this.window, view); } finally { flightEnd(flight); }
      }
    } catch (_) { /* 窗口正在销毁 */ }
  }

  /**
   * 把某个视图提到最上层（= 人看到它）。
   *
   * 实测（Electron 45）：对已在 contentView.children 里的 view 再调
   * addChildView，它会移到末尾 = 最上层，且**不重建合成表面**。
   * 所以这里一次调用就够，不要 remove+add —— 那会闪一帧白。
   */
  _raiseView(view) {
    if (!view || !this.window) return;
    // 先摆背板，再摆活动页 = 两层一起当"可见性"的唯一入口。
    // 顺序不能反：背板一上来就把所有后台视图压在下面，活动页再盖住背板。
    // 导航中活动页没有帧时，露出来的是那张永不导航的白页，不是另一个标签页
    // （背板必须是会画帧的 WebContentsView，裸 View 的 background 不画帧）。
    if (this._backdrop) {
      try { raise(this.window, this._backdrop); } catch (_) { /* 已销毁 */ }
    }
    try { raise(this.window, view); } catch (_) { /* 已销毁 */ }
  }

  /** 「人眼前还是启动页」这个判断只对**没被动过**的启动页成立（见 shouldShowNewTab）。 */
  _spendStartupPrivilege() {
    this.startupTab = null;
  }

  /**
   * 按 shared/tab_audio.cjs 的判据把这一页的声音按住 / 放开。
   *
   * 只在**状态真的变化**时调 setAudioMuted。状态取本进程记的那份，不读
   * webContents.isMuted()：页面自己也能把 <video> 关掉，那个值会把"我们按住的"和
   * "页面本来就静音的"混成一件事，而回执里的 `muted` 必须是前者。
   * 抛错静默 —— 视图正在销毁时这一步本来就没有意义。
   */
  _applyMute(tabId) {
    const view = this._getView(tabId);
    if (!isAlive(view)) return;
    const mute = tabAudio.shouldMute({
      tabId,
      activeTab: this.activeTab,
      group: this.groupOfTab(tabId),
    });
    if (this._mutedTabs.has(tabId) === mute) return;
    try { view.webContents.setAudioMuted(mute); } catch (_) { /* 视图正在销毁 */ }
    if (mute) this._mutedTabs.add(tabId);
    else this._mutedTabs.delete(tabId);
  }

  /**
   * 全表重算。切标签页 / 关标签页之后调 —— 这两件事改变的正是"谁在人眼前"，
   * 也就是判据里的 activeTab。新建标签页只算自己那一条（见 newTab 里的 _applyMute）。
   */
  _syncMute() {
    for (const tabId of this.tabs.keys()) this._applyMute(tabId);
  }

  setActive(tabId) {
    if (!this.tabs.has(tabId)) return false;
    // 「人眼前还是启动页」这个特权是一次性的：一旦有人（人点了标签页、或 agent 显式
    // 把某一页顶到眼前）真正选过一次，之后新开的标签页就不再顶替它了 ——
    // 否则 agent 每开一页都会把上一页顶掉，等于永远在抢视野。
    if (this.startupTab !== null && tabId !== this.startupTab) this.startupTab = null;
    this.activeTab = tabId;
    // body / 记录淘汰要"先牺牲后台 tab"，所以必须让它知道谁是活跃的。
    this.networkMonitor.setActiveTab(tabId);
    const view = this._getView(tabId);
    if (view) {
      this._attachView(view);
      this._raiseView(view);
      this._layoutView(view);
      // 旧画面残留的可疑路径就是这条：view 被摘下来过（切去别的 tab）时它的 surface
      // 像素停在最后那一刻，切回来时合成器可能直接复用那张图。默认**不**在这里重绘
      // —— 切标签页是最高频的动作之一，挂上 1px 微调就变成用户看到的抽搐。
      // 真的遇到"切回来还是上一页"再开 AI_BROWSER_HOT_REPAINT=hard（判据见 _hotRepaintHard）。
      if (this._hotRepaintHard()) {
        try { this._forceRepaint(view, { hard: true }); } catch (_) { /* 视图正在销毁 */ }
      }
      this._focusWebContents(view);
      view.webContents.setBackgroundThrottling(false);
    }
    // "谁在人眼前"变了，声音的归属也就变了：新顶上来的一页放开，被顶下去的
    // agent 页按住（人的页照旧响）。放在 if (view) 外面是因为 view 拿不到时
    // activeTab 也已经改了，全表重算比"只动这一页"更诚实。
    this._syncMute();
    return true;
  }

  /**
   * 让**页面**处于活动状态，但**不**把窗口拽到前台。
   *
   * 这是实测出来的（e2e/focus_ws.cjs）：ui.new_tab / ui.set_active_tab 每次都调
   * webContents.focus()，而它会把整个窗口激活 —— agent 每开一个标签页就把人正在
   * 做的事打断一次。其它所有操作（act / get_tree / evaluate / peek / scroll /
   * canvas / network）经逐项测量都不抢焦点，只有这两个不是。
   *
   * AI_BROWSER_FOCUS=auto（默认）：不碰真实窗口焦点，改用 CDP
   *   Emulation.setFocusEmulationEnabled 让页面内的 document.hasFocus() 等状态
   *   保持正常（依赖它的懒加载 / 动画 / 富文本聚焦态不会僵住），但键盘焦点留在
   *   用户那边 —— 这正是我们要的。
   *   always：旧行为，直接把焦点交给 web contents（个别站点确需时用）。
   *   never：两者都不做。
   */
  _focusWebContents(view) {
    const policy = String(process.env.AI_BROWSER_FOCUS || 'auto').toLowerCase();
    try {
      if (!view || !view.webContents || view.webContents.isDestroyed()) return;
      if (policy === 'never') return;
      if (policy === 'always') {
        // always 的契约是每次操作都把窗口和页面带到前台；只调 webContents.focus()
        // 不足以激活 BrowserWindow，因此这里与 _focusWindow 一样显式 show/moveTop/focus。
        try {
          if (this.window.show) this.window.show();
          if (this.window.moveTop) this.window.moveTop();
          if (this.window.focus) this.window.focus();
        } catch (e) { /* 窗口已销毁 */ }
        view.webContents.focus();
        return;
      }
      // auto：只"伪造"页面内的焦点状态。CDP 尚未 attach（首次导航前的短暂窗口期）
      // 会 reject，静默忽略 —— 绝不因此影响标签页创建或导航。
      const p = view.webContents.debugger.sendCommand(
        'Emulation.setFocusEmulationEnabled', { enabled: true }
      );
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* debugger 未 attach / 页面已销毁 —— 忽略 */ }
  }

  /**
   * 窗口尺寸诊断 / 复现入口（ui.window_bounds）。
   *
   * 存在的理由：**布局类缺陷此前无法复现也无法回归** —— 没有入口能把窗口改成
   * 另一个尺寸，于是"窗口放大/缩小/全屏之后视图错位、内容缩成一小块"这类问题
   * 只能靠人手拖窗口碰运气。读的时候返回窗口 bounds / content bounds / 各视图
   * 实际 bounds，一眼就能看出"视图没跟上窗口"。
   *
   * 不传尺寸时纯读；传了就 setBounds + 立刻重排，再回读实际结果（不做乐观报告）。
   */
  /**
   * 窗口可见性 / 最小化（读 + 改）。`ui.window`。
   *
   * 为什么必须有（2026-10-28，用户要求"跟无头浏览器一样无感知运行"）：
   * 在这之前没有任何一条路能让 agent 自己决定窗口显示与否 —— 窗口一旦被隐藏，
   * 下一次操作触发的 _focusWindow 又把它拽回来，于是"后台运行"根本不是一个
   * 稳定状态。现在可见性成为显式状态：
   *   - 人：Dock 图标（app 'activate'）/ 手动最小化，随时能点开；
   *   - agent：ui.window {visible|minimized}，AI_BROWSER_START_HIDDEN=1 启动即隐藏。
   *
   * 三条实现约束：
   * 1. **隐藏不影响任何页面能力**。视图仍挂在这个窗口上、几何照算，读树/动作/
   *    截图/上传/下载/对话框全部照旧（`npm run background` 里 20 条断言钉住）。
   * 2. **隐藏不抢焦点**。show 默认走 showInactive()，只有调用方显式 focus:true
   *    才把窗口带到前台 —— 这是"人主动要打开它"和"agent 偷偷弹窗"的区别。
   * 3. **恢复显示后要重排**。macOS/Windows 显示瞬间 content 尺寸与隐藏时不同，
   *    不重排就会出现"视图底部溢出"（Windows 上实测 26px，见 showInitialWindow）。
   */
  /** 窗口此刻是不是"人真的能看见"。判断绘制类问题时它是前置条件（见 _schedulePaintAudit）。 */
  _windowVisible() {
    try {
      if (!this.window) return false;
      if (this.window.isMinimized && this.window.isMinimized()) return false;
      if (this.window.isVisible && !this.window.isVisible()) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  windowState() {
    const out = { ok: true };
    try {
      out.visible = !!(this.window.isVisible && this.window.isVisible());
      out.minimized = !!(this.window.isMinimized && this.window.isMinimized());
      out.focused = !!(this.window.isFocused && this.window.isFocused());
      out.bounds = this.window.getBounds();
    } catch (_) {
      return { ok: false, error: 'no-window' };
    }
    out.tabs = this.tabs.size;
    out.active_tab = this.activeTab;
    out.headless_ready = true;   // 后台能力已可用；留给调用方判断的显式承诺
    return out;
  }

  setWindowVisible(visible, opts = {}) {
    if (!this.window) return { ok: false, error: 'no-window' };
    try {
      if (visible) {
        if (this.window.isMinimized && this.window.isMinimized()) {
          try { this.window.restore(); } catch (_) { /* 已销毁 */ }
        }
        if (opts.focus === true && this.window.show) this.window.show();
        else if (typeof this.window.showInactive === 'function') this.window.showInactive();
        else if (this.window.show) this.window.show();
        this.afterShowRelayout();
        // 人刚刚把窗口点开：立刻自检一次"这一页到底画出来没有"。
        // 后台期间故意不判（见 _schedulePaintAudit），所以这里是唯一能兜住
        // "agent 在后台把页面搞白了、人一打开正好看到白屏"的时刻。
        this._schedulePaintAudit(this.activeTab, 700);
      } else {
        if (this.window.hide) this.window.hide();
      }
    } catch (e) {
      return { ok: false, error: String(e && e.message || e), ...this.windowState() };
    }
    return this.windowState();
  }

  async setWindowMinimized(min) {
    if (!this.window) return { ok: false, error: 'no-window' };
    try {
      if (min) {
        if (this.window.minimize) this.window.minimize();
      } else {
        if (this.window.restore) this.window.restore();
        this.afterShowRelayout();
      }
    } catch (e) {
      return { ok: false, error: String(e && e.message || e), ...this.windowState() };
    }
    // macOS 的 miniaturize 是带动画的：isMinimized() 在动画结束前仍返回 false，
    // 当场回读会告诉调用方"没最小化"（实测踩到）。等动画走完再报，回执才是真的。
    await new Promise((r) => setTimeout(r, 280));
    return this.windowState();
  }

  /**
   * 显示之后补几次重排。Windows 上 show() 之后原生边框才生效，content 高度会变
   * 而外框不变 → 不触发 resize → 视图按显示前的尺寸布局，底部溢出（实测 26px）。
   * 与 index.js 的 showInitialWindow 同一套理由，三次是为了覆盖边框真正应用的时刻。
   */
  afterShowRelayout() {
    const relayout = () => {
      try {
        for (const [id, v] of this.tabs) {
          if (id === this.activeTab) this._layoutView(v);
        }
        const v = this._getView(this.activeTab);
        if (v && v.webContents && !v.webContents.isDestroyed()) v.webContents.invalidate();
      } catch (_) { /* 窗口/视图已销毁 */ }
    };
    relayout();
    const t1 = setTimeout(relayout, 150);
    const t2 = setTimeout(relayout, 450);
    if (t1.unref) t1.unref();
    if (t2.unref) t2.unref();
  }

  windowBounds(next) {
    const snapshot = () => {
      const out = { ok: true };
      try { out.bounds = this.window.getBounds(); } catch (_) { /* 窗口已销毁 */ }
      try { out.content = this.window.getContentBounds(); } catch (_) { /* 窗口已销毁 */ }
      // hot_mode 是**当前档位**，soft/hard 两个数是**已经发生过几次**。
      // 报旧画面问题时先看档位，否则"没生效"和"没开"看起来一模一样。
      out.repaints = {
        soft: this._repaintCount || 0,
        hard: this._hardRepaintCount || 0,
        hot_mode: this._hotRepaintHard() ? 'hard' : 'soft',
      };
      const views = {};
      for (const [id, view] of this.tabs) {
        try { views[id] = view.getBounds(); } catch (_) { /* 视图已销毁 */ }
      }
      out.views = views;
      // 背板诊断：z 序错一层，页面加载期就会露出别人的标签页；没有这个字段，
      // "背板没生效"和"背板没画"在截图上长得一模一样。
      try {
        const kids = this.window.contentView && this.window.contentView.children || [];
        out.backdrop = {
          present: !!this._backdrop,
          attached: !!this._backdrop && kids.indexOf(this._backdrop) >= 0,
          index: this._backdrop ? kids.indexOf(this._backdrop) : -1,
          children: kids.length,
          bounds: this._backdrop ? this._backdrop.getBounds() : null,
        };
      } catch (_) { /* 窗口已销毁 */ }
      return out;
    };
    if (!next || typeof next !== 'object') return snapshot();
    let cur;
    try { cur = this.window.getBounds(); } catch (e) { return { ok: false, error: 'no-window' }; }
    const nb = { x: cur.x, y: cur.y, width: cur.width, height: cur.height };
    for (const k of ['x', 'y', 'width', 'height']) {
      if (typeof next[k] === 'number' && isFinite(next[k]) && next[k] > 0) nb[k] = Math.round(next[k]);
    }
    try {
      this.window.setBounds(nb);
    } catch (e) {
      return { ok: false, error: 'setBounds failed: ' + (e && e.message), ...snapshot() };
    }
    // 尺寸变了就必须让每个视图重新栅格化：setBounds 只改几何，surface 可能还是
    // 旧尺寸的 —— 那正是"内容缩成左上角一小块、其余全白"的成因（见 SPEC 白屏一节）。
    const view = this._getView(this.activeTab);
    if (view) {
      this._layoutView(view);
      try { view.webContents.invalidate(); } catch (_) { /* 已销毁 */ }
    }
    return snapshot();
  }

  _layoutView(view) {
    // 弹窗按它请求的矩形，其余铺满 —— 判据只在 _expectedBounds 一处，别再抄第二份。
    view.setBounds(this._expectedBounds(this._tabIdForView(view)));
  }

  addSubscription(sessionId, events) {
    const existing = this.subscriptions.get(sessionId) || new Set();
    events.forEach(e => existing.add(e));
    this.subscriptions.set(sessionId, existing);
    if (events.includes('network') || events.includes('network_response')) this._startNetworkMonitor(sessionId);
    if (events.includes('js_error') || events.includes('unhandledrejection')) this._startRuntimeMonitor(sessionId);
  }

  _networkRequestMap = new Map(); // requestId -> {url, tabId, finished}

  // DEPRECATED：被 ui.network_list / ui.network_get 取代（下一主版本删除）。
  // 兼容行为：按 url_pattern 选【最近完成】的匹配项（旧实现按 Map 正向遍历，
  // 同 URL 多次请求时拿到的是最旧那条），响应仍保持旧形状 {body:string|null}。
  async getNetworkBody(urlPattern, tabId) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const view = this._getView(tid);
    const dbg = view && view.webContents && view.webContents.debugger;
    if (!dbg || typeof dbg.isAttached !== 'function' || !dbg.isAttached()) return null;

    const rec = this.networkMonitor.findLatestFinished(tid, urlPattern || '');
    if (rec) {
      try {
        const detail = await this.networkMonitor.get(rec.network_id, {
          include_response_body: true,
          body_limit: 5000,
        });
        const body = detail && detail.response && detail.response.body && detail.response.body.raw
          ? detail.response.body.raw.data : null;
        return body == null ? null : body;
      } catch (e) {
        // body 被淘汰/不可用：旧契约只能表达 null，但至少不谎报成空响应。
        return null;
      }
    }

    // 抓包关闭时退回旧索引路径（Network 域可能由订阅启用但未记日志）。
    for (const [requestId, entry] of this._networkRequestMap) {
      if (entry.tabId === tid && entry.finished && entry.url.indexOf(urlPattern) >= 0) {
        try {
          const result = await dbg.sendCommand('Network.getResponseBody', { requestId });
          return result.body ? result.body.slice(0, 5000) : null;
        } catch(e) { return null; }
      }
    }
    return null;
  }

  removeSubscription(sessionId, events) {
    const existing = this.subscriptions.get(sessionId);
    if (!existing) return;
    events.forEach(e => existing.delete(e));
    if (existing.size === 0) {
      this.subscriptions.delete(sessionId);
      this._stopNetworkMonitor(sessionId);
      this._stopRuntimeMonitor(sessionId);
    }
  }

  // Per-tab shared CDP debugger. A webContents can only be debugger-attached
  // once, so attach + a single message listener happen exactly once per tab; the
  // Network and Runtime domains are enabled lazily per demand, and subscribers
  // are reference-counted so the shared debugger is detached only when the last
  // network AND runtime subscriber both leave.
  _cdpTabs = new Map();            // tabId -> { wc, domains:Set<'Network'|'Runtime'> }
  // ER-010B §3A.8：两个 registry 各司其职 —— _cdpEntriesByWc（弱表）回答"这个活 wc
  // 是否已有 entry"（一个活 wc 永远至多一个 entry ⇒ 至多一条在途 Page.enable）；
  // _allCdpEntries（强集合）供 close()/生命周期审计枚举退休 entry。二者由
  // _releaseEntryRegistries 成对释放。
  // 注意：这里刻意用**类字段**声明（与 _cdpTabs 同款写法）—— 不写成
  // `this._x = new Set()` 构造器赋值，test_tab_state_reset.js 的完整性闸门
  // 只抓构造器赋值，而这两个容器按 wc/entry 记账、不按 tabId，不归 per-tab 清理。
  _cdpEntriesByWc = new WeakMap(); // WebContents -> entry（弱表：wc 死了自动可回收）
  _allCdpEntries = new Set();      // entry 强引用集（退休未决的 entry 也必须可枚举）
  _cdpGeneration = 0;              // entry 单调代号（永不复用）
  _closing = false;                // close() 置位：冻结 _newCdpEntry，冻结新生命周期
  _identityApplied = new Set();    // 已通过 CDP 下发 UA-CH 元数据的 tab（供 server_info 观测）
  // 被 ui.canvas_configure 显式点名的 tab：不受全局开关影响。
  // "默认关"必须留一条**当前这一页**就能打开的路，否则能力等于没了。
  _canvasHookForced = new Set();
  _networkSubscribers = new Set(); // sessionIds currently using network events
  _runtimeSubscribers = new Set(); // sessionIds currently using js_error events

  // Attach the shared per-tab debugger if needed and enable a CDP domain.
  // ---- canvas 绘制调用记录 ----
  //
  // 必须在首个真实导航**之前**注入：canvas 是有状态的立即模式 API，页面加载时
  // 就把内容画完了，之后再注入什么都录不到。
  //
  // 两个关键点：
  // 1. Page.addScriptToEvaluateOnNewDocument **不传 worldName** 才进页面 main world。
  //    contextIsolation:true 下 preload 活在 isolated world，改自己 world 的原型
  //    截不到页面代码的调用。
  // 2. 用 Runtime.addBinding 安装上报通道（binding 名每 tab 随机，避免跨 tab 串台），
  //    回传在 CDP 的 Runtime.bindingCalled 里收取。
  /**
   * 这个 tab 该不该装 canvas hook。两种命中：
   *   · 被 ui.canvas_configure 显式点过名（本 tab 生命周期内一直算点名）；
   *   · AI_BROWSER_CANVAS_HOOK 的域名列表命中这个 URL 的 host。
   * 判据只看"这一页要不要"，不看"agent 有没有在读" —— 读 canvas 之前必须先
   * configure，那条就是显式点名，不需要在这里再猜一次。
   */
  _canvasHookWanted(tabId, url) {
    if (this._canvasHookForced.has(tabId)) return true;
    let host = '';
    try { host = new URL(url).hostname; } catch (_) { /* 相对地址 / about:blank：按未命中 */ }
    return isCanvasHookEnabled(process.env.AI_BROWSER_CANVAS_HOOK, host);
  }

  async _ensureCanvasHook(tabId, view) {
    const currentUrl = (() => {
      try { return view.webContents.getURL(); } catch (_) { return ''; }
    })();
    if (!this._canvasHookWanted(tabId, currentUrl)) {
      this.canvasMonitor.markHook(tabId, false, [
        'canvas hook 未启用：默认关闭（改的是页面可见的原生 getContext）。'
        + '要读这一页的 canvas 语义就调 ui.canvas_configure，它会强制装到当前 tab；'
        + '要长期开启某类站点用 AI_BROWSER_CANVAS_HOOK=host1,host2',
      ]);
      return false;
    }
    const DEBUG = process.env.AI_BROWSER_CANVAS_DEBUG === '1';
    const log = (...a) => { if (DEBUG) console.error('[canvas-hook]', ...a); };
    try {
      this._ensureCdp(tabId, view, 'Page');
      const dbg = view && view.webContents && view.webContents.debugger;
      if (!dbg || typeof dbg.isAttached !== 'function' || !dbg.isAttached()) {
        this.canvasMonitor.markHook(tabId, false, ['cdp debugger not attached']);
        return false;
      }
      const bindingName = `__aiCanvasReport_${tabId}_${Math.random().toString(36).slice(2, 8)}`;
      const source = buildCanvasHookSource({
        bindingName,
        bridgeKey: CANVAS_BRIDGE_KEY,
        mode: 'semantic',
      });

      // ⚠️ 实测结论：在**刚创建的视图**上，await dbg.sendCommand('Runtime.enable')
      // 永远不返回（试过 20 秒、8 次重试，全部挂死），而同样"发了不等"的
      // Network.enable 却是生效的。也就是说：命令能送达，但响应在这个阶段回不来。
      // 因此这里一律 **fire-and-forget**，改用 Runtime.evaluate 去**验证**是否真的装上。
      // await 的 CDP 命令在**页面加载之后**是可用的（network 的 getResponseBody
      // 就是证据），但在刚创建的 tab 上会挂死。因此本方法只在加载完成后被调用，
      // 这里一律 await，并把每一步的失败原因打出来便于定位。
      const step = async (label, method, params, ms = 4000) => {
        let timer = null;
        const t = new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(label + ' timeout ' + ms + 'ms')), ms);
        });
        try {
          return await Promise.race([dbg.sendCommand(method, params), t]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const tryStep = async (label, method, params, ms) => {
        try {
          await step(label, method, params, ms);
          log(label, 'ok');
          return true;
        } catch (e) {
          log(label, 'FAIL', (e && e.message) || e);
          return false;
        }
      };

      await tryStep('Runtime.enable', 'Runtime.enable', {}, 4000);
      await tryStep('Page.enable', 'Page.enable', {}, 4000);
      await tryStep('Runtime.addBinding', 'Runtime.addBinding', { name: bindingName }, 4000);
      // 对**后续**导航生效（这才是拿到完整绘制历史的正路）
      await tryStep('Page.addScriptToEvaluateOnNewDocument', 'Page.addScriptToEvaluateOnNewDocument', { source }, 4000);

      // 对**已经加载过**的当前页面直接注入，并抓运行时异常（脚本是否真跑起来）
      try {
        const r = await step('Runtime.evaluate', 'Runtime.evaluate',
          { expression: source, returnByValue: true, awaitPromise: false }, 6000);
        const ed = r && r.exceptionDetails;
        if (ed) log('hook 脚本运行时异常:', JSON.stringify(ed).slice(0, 800));
        else log('Runtime.evaluate(注入当前页) ok');
      } catch (e) {
        log('Runtime.evaluate FAIL', (e && e.message) || e);
      }

      this._canvasBindings.set(bindingName, tabId);

      let ok = false;
      try {
        const r = await step('probe', 'Runtime.evaluate', {
          expression: `typeof window[${JSON.stringify(CANVAS_BRIDGE_KEY)}]`,
          returnByValue: true,
        }, 4000);
        const v = r && r.result && r.result.value;
        log('probe typeof bridge =', v);
        ok = v === 'object';
      } catch (e) {
        log('probe FAIL', (e && e.message) || e);
      }
      this.canvasMonitor.markHook(
        tabId,
        ok,
        ok ? [] : ['hook 命令已执行但页面内未生效（见 AI_BROWSER_CANVAS_DEBUG=1 日志）']
      );
      return ok;
    } catch (e) {
      this.canvasMonitor.markHook(tabId, false, [`canvas hook install failed: ${(e && e.message) || e}`]);
      return false;
    }
  }

  /**
   * 窗口焦点策略 —— 这是个真实的可用性问题：agent 每次点击/输入都把窗口
   * 拽到最前，等于人完全没法用电脑。
   *
   * AI_BROWSER_FOCUS:
   *   auto   (默认) **完全不碰窗口状态**：不 show、不 moveTop、不 focus。
   *                  改的是**页面侧**：给这一页一发 CDP 焦点伪造，让 document 的
   *                  焦点态与可见性自认正常（见 _focusWebContents）。
   *                  ⚠️ 这里原先写的是"CDP 受信输入在窗口隐藏时依然生效，后台窗口
   *                  不会被丢事件" —— 那句话 2026-11-03 被逐杠杆实测**证伪**：被丢的
   *                  正是模拟输入，条件是那一份文档自报 hidden。不 show 窗口这件事
   *                  依然成立（而且是不变量），但"输入送得进去"靠的是下面那一招，
   *                  不是窗口状态。判据与补救见 _inputGate / shared/input_routing.cjs。
   *                  降频那一半仍然是真的：disable-backgrounding-occluded-windows /
   *                  disable-renderer-backgrounding / disable-background-timer-throttling
   *                  让后台窗口不降频 —— 定时器与 rAF 照跑，被丢弃的只有模拟输入。
   *                  这是"无头式运行"的前提：窗口隐藏必须是**稳定状态**，而不是
   *                  "下一次操作就弹回来"。
   *   always        旧行为：每次都 show + moveTop + focus（需要抢焦点时用）。
   *   never         窗口照旧完全不碰（这一条与 auto 相同，保留名字是为兼容老配置）。
   *                 但页面侧那一招**一并关掉**。这不强制 renderer 报 hidden：
   *                 如果页面实际仍是 visible，输入照常可用；如果它实际报告 hidden，
   *                 _inputGate 会如实拒绝（e2e/input_routing_ws.cjs 的 [B] 阶段钉住）。
   *
   * ⚠️ 2026-10-28 之前 auto 会"窗口被最小化/隐藏就 restore + showInactive"，
   * 依据是当时的产品不变量"窗口必须真实可见"。多 agent 并用之后这条不变量反过来
   * 咬人：agent 每操作一次，隐藏的窗口就自己爬出来一次 —— 人在用电脑，窗口在
   * 后台不停弹。现在改成：**窗口可见性只由人（Dock/activate）和显式 ui.window 决定**。
   */
  _focusWindow(view) {
    const policy = String(process.env.AI_BROWSER_FOCUS || 'auto').toLowerCase();
    if (policy !== 'always') return;
    try {
      if (this.window.show) this.window.show();
      if (this.window.moveTop) this.window.moveTop();
      if (this.window.focus) this.window.focus();
      if (view && view.webContents && view.webContents.focus) view.webContents.focus();
    } catch (e) { /* 窗口已销毁等情况，忽略 */ }
  }

  _canvasTab(tabId) {
    return tabId !== undefined ? tabId : this.activeTab;
  }

  canvasList(tabId) {
    return this.canvasMonitor.list(this._canvasTab(tabId));
  }

  canvasRead(tabId, opts = {}) {
    return this.canvasMonitor.read(this._canvasTab(tabId), opts || {});
  }

  async canvasConfigure(tabId, opts = {}) {
    const tid = this._canvasTab(tabId);
    const mode = this.canvasMonitor.setMode(tid, opts.mode);
    if (opts.clear) this.canvasMonitor.clear(tid);
    const view = this._getView(tid);
    if (view) {
      // canvas_configure 就是"显式点名"：这一页要读 canvas 语义，所以即便全局
      // 开关关着（默认）也给这个 tab 装上。
      this._canvasHookForced.add(tid);
      await this._ensureCanvasHook(tid, view);
      // 只有调用方显式要求才重载：hook 对"安装之前已经画完"的内容无能为力，
      // 重载是唯一能拿到完整绘制历史的办法 —— 但它会丢掉用户当前状态，
      // 所以绝不默认做。
      if (opts.reload === true) {
        try { view.webContents.reload(); } catch (e) {}
      }
    }
    const st = this.canvasMonitor.list(tid);
    return {
      mode,
      hook_installed: st.hook_installed,
      // hook 只对安装之后的绘制生效；安装前已经画完的内容拿不回来。
      effective: 'immediate_future_calls',
      past_content_recovered: false,
      reload_required_for_complete_history: !st.hook_installed,
      retention: st.retention,
      warnings: st.warnings,
    };
  }

  // Screenshot fallback for ordinary app canvases. This is deliberately limited
  // to the current top-level document; cross-origin/OOPIF challenge surfaces are
  // not traversed. Pixels and action coordinates are returned in separate spaces.
  async canvasCapture(tabId, canvasId) {
    const tid = this._canvasTab(tabId);
    const view = this._getView(tid);
    if (!view) return null;
    const dbg = view.webContents && view.webContents.debugger;
    if (!dbg || typeof dbg.isAttached !== 'function' || !dbg.isAttached()) return null;
    const details = await this.evaluate(
      `(function(id){
        var els=document.querySelectorAll('canvas');
        for(var i=0;i<els.length;i++){
          var e=els[i];
          if(e.__aiCanvasId===id||e.id===id){
            var r=e.getBoundingClientRect(), s=getComputedStyle(e), quad=null;
            try {
              var qs=typeof e.getBoxQuads==='function' ? e.getBoxQuads({box:'content'}) : null;
              if(qs&&qs[0]){
                var q=qs[0];
                quad={p1:{x:q.p1.x,y:q.p1.y},p2:{x:q.p2.x,y:q.p2.y},
                      p3:{x:q.p3.x,y:q.p3.y},p4:{x:q.p4.x,y:q.p4.y}};
              }
            } catch(_){}
            return {
              rect_css:{x:r.x,y:r.y,width:r.width,height:r.height},
              backing_store:{width:e.width,height:e.height},
              device_pixel_ratio:Number(window.devicePixelRatio)||1,
              css_transform:s.transform||'none',
              content_quad:quad
            };
          }
        }
        return null;
      })(${JSON.stringify(String(canvasId || ''))})`,
      tid
    );
    const rect = details && details.rect_css;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
    try {
      const res = await dbg.sendCommand('Page.captureScreenshot', {
        format: 'png',
        clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
      });
      const data = (res && res.data) || null;
      if (!data) return null;
      const imagePixels = canvasGeometry.readPngDimensions(data);
      const geometry = canvasGeometry.buildCanvasGeometry({
        rect_css: details.rect_css,
        backing_store: details.backing_store,
        image_pixels: imagePixels,
        device_pixel_ratio: details.device_pixel_ratio,
        css_transform: details.css_transform,
        content_quad: details.content_quad,
      });
      return {
        mime_type: 'image/png',
        data_base64: data,
        // Backward-compatible fields remain explicitly CSS viewport dimensions.
        width: rect.width,
        height: rect.height,
        width_css: rect.width,
        height_css: rect.height,
        rect_css: details.rect_css,
        backing_store_px: details.backing_store,
        image_pixels: imagePixels,
        device_pixel_ratio: details.device_pixel_ratio,
        coordinate_spaces: geometry.coordinate_spaces,
        geometry,
        frame_scope: 'main_frame_only',
        warning: 'visual fallback; consumes caller visual tokens. This capture does not inspect child/OOPIF documents.',
      };
    } catch (e) {
      return null;
    }
  }

  // === 浏览器级对话框（alert / confirm / prompt / beforeunload）===
  //
  // 这类对话框由 Chromium 交给 embedder 渲染，Electron 画成原生 sheet：不在
  // DOM、不在 AX 树、点不到；**而且打开期间渲染器被阻塞**（Runtime.evaluate
  // 都不返回）。所以它必须由主进程应答 —— 页面侧的任何办法（JS 覆盖
  // window.confirm、语义树里找按钮）都治不了"渲染器已经停住"这件事。
  //
  // 应答走 CDP `Page.handleJavaScriptDialog`：该命令由浏览器进程处理，不需要
  // 渲染器，所以对话框阻塞页面时它照样生效。
  /**
   * 给这个 tab 装上"对话框盯梢"，并且**只有确认 Page 域真的启用了才算装上**。
   *
   * 为什么必须确认：`Page.javascriptDialogOpening` 只在 Page 域启用之后才广播，而
   * alert/confirm 是浏览器进程画的原生 sheet —— 它一打开就把渲染器冻住，此后任何要
   * 排队的命令都进不去，只能由浏览器进程应答（`Page.handleJavaScriptDialog`）。
   * 收不到事件 = 解不开 = 这条 tab 从此每条命令都超时。
   *
   * 旧实现是 attach 那一刻发一条 `Page.enable` **不等回执**、并且当场把 tab 记成
   * "已盯梢"。而 attach 恰恰最常发生在导航中/渲染器还没就绪的时候（本文件好几处都
   * 踩过：那时 Page.enable 会挂住或被拒），于是这条 tab 永远不会再试第二次。
   * 以前 background_ws 的 B2 是绿的，靠的是截图的 CDP 档顺手又发了一次 enable ——
   * 2026-11-03 把取帧档位改成 surface 优先之后，那层巧合没了，缺陷当场暴露：
   * 一个 alert 把整条 tab 冻到测试结束（act 超时 → get_tree 超时 → navigate 超时 →
   * 窗口连最小化都做不动）。
   *
   * 现在：回执成功才记账，失败就留给下一个时机（文档就绪、动作之前）再补。
   * 幂等，且同一 tab 同时只发一条 enable。
   *
   * ER-010B §3A.4(c)：本方法**只消费调用方递进来的 arming record**，绝不自己创建、
   * 替换或删除一条 —— record 的创建与 armRequested 声明唯一归 _startArming。
   * 同一 tab 上已经有人在装时（递归 _ensureCdp → _startArming），看到的就是
   * 现存的同一条 record/promise，不会起第二条 attempt。
   *
   * @returns {Promise<boolean>} 这条 tab 现在有没有被盯住
   */
  async _armDialogWatch(tabId, view, record) {
    const v = view || this._getView(tabId);
    const wc = v && v.webContents;
    // record 必须还属于当前 entry 与同一个 wc；record 缺失（不应发生，防御）也不装。
    if (!record || !wc || record.wc !== wc || record.entry !== this._cdpTabs.get(tabId)) return false;
    if (this._wcState(wc) !== 'alive') return false;
    // 持久成功态先查：已经盯住（acked + wc 绑定 watch record）就不重启、不发命令。
    if (this._isArmingComplete(record.entry, wc, tabId)) return true;

    const p = this._ensureCdp(tabId, v, 'Page'); // 递归 _startArming 只会复用同一条 record
    const entry = this._cdpTabs.get(tabId);
    if (!entry || entry !== record.entry || entry.wc !== wc) return false;
    if (!p) {
      // 没 promise = 要么 Page 已经 acked，要么压根没挂上调试器。
      // ER-010B：!p 分支**只信 acked**（决不查 domains —— domains 只是请求登记，
      // 同步 throw / 非 thenable 都能伪造它），否则就是把"没 attach"记成"已经盯住"。
      if (entry.acked.has('Page') && !entry.pending.has('Page') && !entry.poisoned.has('Page')) {
        this._setWatchRecord(tabId, wc, entry);
        return true;
      }
      return false;
    }
    const attempt = entry.pending.get('Page');
    if (!attempt) return false;

    try {
      await withDeadline(attempt.promise, this._dialogArmBudgetMs(), 'page_enable_dialog_watch');
    } catch (_) {
      // 预算内没等到回执：把这条 attempt 标记为 abandoned + poisoned（pending 保留，
      // 绝不声称取消底层命令）。不算装上，下一个时机再补。
      try { this._markAttemptAbandoned(tabId, entry, 'Page', attempt); }
      catch (err) { recordError('cdp_arming_abandon_failed', { tab: tabId, message: String(err && err.message) }); }
      return false;
    }
    try {
      if (this._cdpTabs.get(tabId) !== entry || entry.wc !== wc
          || this._wcState(wc) !== 'alive') return false;
      if (attempt.abandoned || !entry.acked.has('Page') || entry.pending.has('Page')) return false;
      this._setWatchRecord(tabId, wc, entry);
      return true;
    } catch (err) {
      // await 之后的同步失败：调用方的 .catch 也观测得到，这里如实落账后按失败算。
      recordError('cdp_arming_failed', { tab: tabId, message: String(err && err.message) });
      return false;
    }
  }

  /**
   * 导航后补装盯梢（幂等钩子）。
   *
   * attach 的那一刻往往是这条 tab 最不具备"命令能被接单"条件的时刻；文档就绪之后才
   * 是该发 Page.enable 的时候。所以除了 attach 时顺手试一次，每次主文档导航完成都再
   * 试一次 —— 已经盯住了就只有一次绑定查询，不发消息。
   *
   * ER-010B §3A.4(c)：重试一律走工厂请求路径 _requestEntryArming，不再直接调
   * _armDialogWatch。wc 销毁的清理归**每个 entry 自己的 destroyed 处理器**
   * （_onWebContentsDestroyed，按 entry/wc 身份摘记录）—— 旧 wc 的销毁绝不能
   * 无差别删掉同 tabId 上新 wc 的盯梢记录，所以这里不再挂 destroyed 删除。
   */
  _attachDialogWatchHook(tabId, view) {
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (!this._dialogWatchHooked) this._dialogWatchHooked = new WeakSet();
    if (this._dialogWatchHooked.has(wc)) return;
    this._dialogWatchHooked.add(wc);
    const retry = () => { this._requestEntryArming(tabId, view); };
    wc.on('dom-ready', retry);
    wc.on('did-navigate', retry);
  }

  /** 补装盯梢时给 Page.enable 的预算（毫秒）。env 可调是为了在单测里不真的等 1.5s。 */
  _dialogArmBudgetMs() {
    const v = Number(process.env.AI_BROWSER_DIALOG_ARM_MS);
    return Number.isFinite(v) && v >= 50 ? v : 1500;
  }

  /** 当前策略（实例字段优先，便于测试/诊断；否则读环境变量）。 */
  _dialogPolicyNow() {
    return this.dialogPolicy || dialogPolicy.policyFromEnv();
  }

  async _handleDialogOpening(tabId, params, entry) {
    const dialog = {
      type: String((params && params.type) || 'alert'),
      message: String((params && params.message) || ''),
      defaultPrompt: params && params.defaultPrompt,
      at: Date.now(),
    };
    const decision = dialogPolicy.decideDialog(dialog, { policy: this._dialogPolicyNow() });
    if (!decision.auto) {
      // manual：不替调用方决定，把状态挂出去（listTabs 可见），由人来点。
      // F-4：陈旧 entry 绝不写当前 tab 的状态。
      if (entry && this._cdpTabs.get(tabId) !== entry) return;
      this._openDialogs.set(tabId, { type: dialog.type, message: dialog.message });
      return;
    }
    // F-4：应答使用捕获 entry 的 wc；命令前由 _answerDialog 再拒绝陈旧 entry。
    const handled = await this._answerDialog(tabId, decision.accept, decision.promptText, entry);
    // await 之后复核身份：A 的迟到应答绝不能删/写 B 的 _openDialogs/_lastDialog。
    if (entry && this._cdpTabs.get(tabId) !== entry) return;
    this._openDialogs.delete(tabId);
    if (!handled) return;
    this._lastDialog.set(tabId, {
      type: dialog.type,
      message: dialog.message,
      accept: !!decision.accept,
      ...(decision.accept && decision.promptText ? { prompt_text: decision.promptText } : {}),
      auto: true,
      at: dialog.at,
    });
  }

  async _answerDialog(tabId, accept, promptText, entry) {
    // F-4：身份绑定的应答 —— 有 entry 时只用它捕获的 wc，并在命令前拒绝陈旧 entry；
    // 无 entry（兼容旧直调）才回落到按 tabId 查当前视图。
    let wc = null;
    if (entry) {
      if (this._cdpTabs.get(tabId) !== entry) return false;   // 陈旧 entry：绝不发命令
      wc = entry.wc;
    } else {
      const view = this._getView(tabId);
      wc = view && view.webContents;
    }
    if (!wc || this._wcState(wc) !== 'alive') return false;
    try {
      const params = { accept: !!accept };
      if (accept && typeof promptText === 'string' && promptText) params.promptText = promptText;
      await withDeadline(
        wc.debugger.sendCommand('Page.handleJavaScriptDialog', params),
        2000,
        'dialog_handle'
      );
      return true;
    } catch (_e) {
      return false;   // "No dialog is showing" / debugger 未 attach：都不是错误
    }
  }

  /**
   * 兜底：动作超时时**探测**是否有对话框把渲染器冻结了，并按策略应答。
   *
   * 为什么需要它：事件监听依赖 Page 域已启用。若某个 tab 从未启用（或启用被
   * 1500ms deadline 掐掉），我们就收不到 javascriptDialogOpening，但仍然必须
   * 有能力把它解开 —— 否则那条 tab 会永久卡死，只能重启浏览器。
   * CDP 对"没有对话框"会返回 "No dialog is showing"，正好当探测用。
   *
   * @returns {null|{type,message,accept,auto,recovered:true}} 解开了就返回信息
   */
  async recoverBlockedTab(tabId) {
    const tid = tabId !== undefined ? tabId : this.activeTab;
    const decision = dialogPolicy.decideDialog({ type: 'confirm' }, { policy: this._dialogPolicyNow() });
    if (!decision.auto) return null;          // manual 策略：不擅自替人点
    const view = this._getView(tid);
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return null;
    try {
      await withDeadline(
        wc.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: decision.accept }),
        2000,
        'dialog_probe'
      );
    } catch (_e) {
      return null;                            // 没有对话框（或 CDP 不可用）
    }
    const known = this._openDialogs.get(tid) || {};
    this._openDialogs.delete(tid);
    const info = {
      type: known.type || 'unknown',
      message: known.message || '',
      accept: !!decision.accept,
      auto: true,
      recovered: true,
      at: Date.now(),
    };
    this._lastDialog.set(tid, info);
    return info;
  }

  /** 取"这次动作期间"处理过的对话框（回执用）。 */
  _dialogSince(tabId, since) {
    const d = this._lastDialog.get(tabId);
    if (!d || d.at < since) return null;
    const { at, ...rest } = d;
    return rest;
  }

  // ===========================================================================
  // ER-010B Phase A（提案 §3A）：CDP attach 不变量与"验证过的 Ready"契约。
  //
  // 一句话版：`Page` 域启用过的**唯一可信证据**是 entry.acked（由
  // "当前 entry + 同一 wc/wcId/generation + 同一 pending 记录对象 + 未被放弃"
  // 的 fulfillment 写入），而不是 domains 请求登记、不是 attach 成功、更不是
  // "别人也挂了调试器"。快路径的探针 / Runtime.evaluate / Input.dispatchMouseEvent
  // 只在 Ready 为真时允许发出；任何一环失败都 fail-closed。
  //
  // 生命周期唯一事务：
  //   · 创建唯一入口 _newCdpEntry（一个活 wc 永远至多一个 entry，因此至多一条
  //     Page.enable 在途；先 attach → 监听 → 发布 → 才允许 _startArming）；
  //   · 补装唯一启动器 _startArming（唯一 armRequested 声明者、唯一 record 创建者）；
  //   · 清理唯一事务 _retireCdpEntry / _disposeDeadEntry（监听器先摘、detach 只
  //     摘自己 own 的、pending 未决时保留所有权而不是假装取消）；
  //   · 记账清理唯一入口 _cleanupAttempt（身份守卫：record 对象 + wc/wcId/generation）。
  // ===========================================================================

  /** wc 的存活三态（P2-10-02）：unknown ≠ dead —— 量不出就不许 detach/attach。 */
  _wcState(wc) {
    try {
      return (wc && typeof wc.isDestroyed === 'function' && wc.isDestroyed() === true) ? 'dead' : 'alive';
    } catch (_) {
      return 'unknown';
    }
  }

  /**
   * 单一 entry 工厂（§3A.4(a)/§3A.8）。所有 `_cdpTabs` 创建点必须走这里。
   * 返回 null = 本次不创建（close 冻结 / wc 死亡 / 同一活 wc 已有 entry /
   * 监听器安装失败且回滚未证实 / registry 不一致）。arm=true 由工厂在**发布之后**
   * 启动唯一一次补装（P1-16-02：发布先于补装）。
   */
  _newCdpEntry(tabId, wc, opts = {}) {
    const arm = opts.arm === true;
    if (this._closing === true) return null;
    // 1. wc 三态闸门：dead → 先按身份释放旧所有权（监听器摘除成功才释放 registry）；
    //    unknown → 不创建、不动所有权。
    let st;
    try { st = this._wcState(wc); } catch (_) { return null; }
    if (st === 'dead') {
      this._disposeDeadEntry(wc);
      return null;
    }
    if (st === 'unknown') return null;
    // 2. unknown 恢复（同一 wc 曾 own 过附件，现在确认还活着 → 显式还清再重建）。
    const rec = this._tryRecoverUnknown(wc);
    if (rec !== 'no-entry' && rec !== 'recovered') return null;
    // 3. 同一个**活** wc 永远不给第二个 entry —— 无论旧 entry 现役、退休还是中毒。
    if (this._cdpEntriesByWc.get(wc)) return null;
    // 4. 分配（generation 单调，永不复用）。
    const entry = {
      tabId, wc, wcId: wc.id, generation: ++this._cdpGeneration,
      domains: new Set(), pending: new Map(), nextAttemptId: 0,
      acked: new Set(), poisoned: new Set(),
      listener: false, listenerState: 'none', listenerFn: null,
      detachListenerState: 'none', detachListenerFn: null,
      armRequested: false, rollbackPending: false,
      ownedAttachment: false, retired: false, disposing: false,
    };
    // 5. attach：只在**本进程** attach 成功后记 ownedAttachment；外部客户端占着时
    //    attach 抛错 → 不发布任何状态，也永不 detach 别人的会话。
    try {
      wc.debugger.attach('1.3');
      entry.ownedAttachment = true;
    } catch (e) {
      recordError('cdp_attach_failed', {
        tab: tabId,
        message: String((e && e.message) || e).slice(0, 300),
        note: 'debugger.attach 失败（可能被外部客户端占用）；不发布 entry、不 detach',
      });
      return null;
    }
    // 6. 监听器：先存 fn 再注册；注册抛错**绝不**当"没注册成"处理 —— 用同一个 fn
    //    走回滚摘除。摘除被证实 → 不发布 entry（下次调用重试整个创建事务）；
    //    摘除未证实 → entry 以 rollbackPending 保留在两个 registry 里，等待
    //    close()/清理用同一个 fn 重试（P2-12-03：listenerState:'none' 永不作证据）。
    const fn = this._makeCdpListener(tabId, entry);
    entry.listenerFn = fn;
    entry.listenerState = 'removalPending';
    entry.listener = false;
    const detachFn = this._makeCdpDetachListener(tabId, entry, wc);
    entry.detachListenerFn = detachFn;
    entry.detachListenerState = 'removalPending';
    try {
      wc.debugger.on('message', fn);
      entry.listener = true;
      entry.listenerState = 'installed';
      wc.debugger.on('detach', detachFn);
      entry.detachListenerState = 'installed';
    } catch (e) {
      const removed = this._disposeListener(entry);
      if (removed) {
        try {
          if (entry.ownedAttachment) {
            wc.debugger.detach();
            entry.ownedAttachment = false;
          }
        } catch (_e) {
          // F-5：监听器已摘、但 own 的 detach 抛错 —— 绝不丢弃所有权记录。
          // 保留在两个 registry（**不**进现役 _cdpTabs），listenerState:'removed'、
          // listenerFn:null、ownedAttachment:true、detachFailed:true；后续
          // _newCdpEntry 走显式恢复（isAttached → detach），close() 也能从
          // _allCdpEntries 枚举到它重试处置。绝不二次建 entry、绝不丢所有权。
          entry.detachFailed = true;
          entry.listenerState = 'removed';
          entry.listenerFn = null;
          this._cdpEntriesByWc.set(wc, entry);
          this._allCdpEntries.add(entry);
          this._installDestroyedHandler(tabId, entry, wc);
          recordError('cdp_rollback_detach_failed', {
            tab: tabId,
            note: 'listener removed but owned detach threw; ownership retained for retry',
          });
        }
        return null;
      }
      entry.rollbackPending = true;
      entry.listenerState = 'removalFailed';
      this._cdpEntriesByWc.set(wc, entry);
      this._allCdpEntries.add(entry);
      this._installDestroyedHandler(tabId, entry, wc);
      return null;
    }
    // 7. 发布（同一同步轮次：per-wc 弱表 + 强集合 + per-tab 现役表）。
    this._cdpEntriesByWc.set(wc, entry);
    this._allCdpEntries.add(entry);
    this._cdpTabs.set(tabId, entry);
    // 7b. 唯一的 destroyed 消费者（P2-12-02）：幂等，close() 竞态是 no-op。
    this._installDestroyedHandler(tabId, entry, wc);
    // 8. arm=false（只有 _ensureNetworkCapture）绝不补装；arm=true 在**发布之后**
    //    启动唯一一次补装 —— 此时 _cdpTabs.get(tabId) === entry 正是 _startArming
    //    的身份前置条件。
    if (arm) this._startArming(tabId, entry);
    return entry;
  }

  /** 每个 entry 恰好一个 message 监听器（§3A.4(i)）：全回调 try 包裹，异常只落账。 */
  _makeCdpListener(tabId, entry) {
    const capturedWc = entry.wc;
    const capturedWcId = entry.wcId;
    const capturedGeneration = entry.generation;
    return (_event, method, params) => {
      try {
        // 派发闸门先于一切状态读取：闸门关着的事件直接丢弃。
        if (entry.listener !== true) return;
        if (entry.listenerState !== 'installed') return;
        if (entry.rollbackPending === true) return;
        // 退休/被替换/正在拆除的 entry 不许再改任何当前 tab 的状态。
        if (this._cdpTabs.get(tabId) !== entry) return;
        if (entry.retired === true || entry.disposing === true) return;
        if (entry.wc !== capturedWc || entry.wcId !== capturedWcId
            || entry.generation !== capturedGeneration) return;
        if (this._wcState(capturedWc) !== 'alive') return;
        const view = this._getView(tabId);
        if (!view || view.webContents !== capturedWc) return;
        this._onCdpMessage(tabId, method, params, entry);
      } catch (err) {
        // 异常绝不逃进 EventEmitter；丢弃该事件并落一条可查的账。
        recordError('cdp_listener_callback_failed', {
          tab: tabId, method, generation: capturedGeneration,
          message: String(err && err.message).slice(0, 300),
        });
      }
    };
  }

  /**
   * Electron emits `detach` when the CDP target/session is disconnected outside
   * PageManager. A live WebContents can outlive its CDP entry, so retire that exact
   * entry immediately and let the next independent Ready request create a new one.
   */
  _makeCdpDetachListener(tabId, entry, wc) {
    return (_event, reason) => {
      try {
        if (entry.disposing === true || entry.retired === true) return;
        if (this._cdpTabs.get(tabId) !== entry
            || this._cdpEntriesByWc.get(wc) !== entry
            || entry.wc !== wc || entry.wcId !== wc.id) return;
        // The event proves this entire CDP session is gone. No command still pending
        // on it can affect a later attachment, so abandon its attempts and settle its
        // arming waiter now; otherwise a never-settling Page.enable would pin the old
        // per-WebContents registry forever and prevent a fresh session from attaching.
        const arming = this._dialogWatchArming.get(tabId);
        if (arming && arming.entry === entry && arming.wc === wc) {
          this._dialogWatchArming.delete(tabId);
          if (arming.settled !== true) {
            arming.settled = true;
            arming.resolve(false);
          }
        }
        for (const attempt of entry.pending.values()) {
          if (attempt && typeof attempt === 'object') attempt.abandoned = true;
        }
        entry.pending.clear();
        entry.domains.clear();
        entry.acked.clear();
        entry.poisoned.clear();
        // The event proves the physical attachment is already gone; avoid a second detach.
        entry.ownedAttachment = false;
        recordError('cdp_debugger_detached', {
          tab: tabId,
          reason: String(reason || 'unknown').slice(0, 100),
          generation: entry.generation,
        });
        this._retireCdpEntry(tabId, entry, 'debugger-detached');
      } catch (err) {
        recordError('cdp_detach_cleanup_failed', {
          tab: tabId,
          generation: entry.generation,
          message: String(err && err.message).slice(0, 200),
        });
      }
    };
  }

  _installDestroyedHandler(tabId, entry, wc) {
    try {
      wc.on('destroyed', () => { this._onWebContentsDestroyed(tabId, entry, wc); });
    } catch (_) { /* 已销毁的 wc 不会再发事件；此处无账可落 */ }
  }

  /** 唯一的 destroyed 消费路径（§3A.4(d)）：身份不匹配直接返回，绝不误删后任。 */
  _onWebContentsDestroyed(tabId, entry, wc) {
    if (this._cdpEntriesByWc.get(wc) !== entry) return; // 已释放 / 已被替换：幂等 no-op
    if (this._cdpTabs.get(tabId) === entry) this._cdpTabs.delete(tabId);
    this._dropWatchRecordIfOwned(tabId, entry, wc);
    this._dropArmingRecordIfOwned(tabId, entry, wc);
    entry.retired = true;
    this._disposeDeadEntry(wc);
  }

  /** 监听器拆除（§3A.4(i)）：先关派发闸，再用**同一个** listenerFn 摘物理监听。 */
  _disposeListener(entry) {
    let ok = true;
    if (entry.listenerState !== 'none' && entry.listenerState !== 'removed') {
      if (!entry.listenerFn) {
        entry.listenerState = 'removalFailed';
        entry.listener = false;
        recordError('cdp_listener_fn_missing', { tab: entry.tabId });
        ok = false;
      } else {
        entry.listener = false;
        entry.listenerState = 'removalPending';
        try {
          entry.wc.debugger.removeListener('message', entry.listenerFn);
          entry.listenerFn = null;
          entry.rollbackPending = false;
          entry.listenerState = 'removed';
        } catch (_) {
          entry.listenerState = 'removalFailed';
          recordError('cdp_listener_remove_failed', { tab: entry.tabId });
          ok = false;
        }
      }
    }
    if (entry.detachListenerState !== 'none' && entry.detachListenerState !== 'removed') {
      if (!entry.detachListenerFn) {
        entry.detachListenerState = 'removalFailed';
        recordError('cdp_detach_listener_fn_missing', { tab: entry.tabId });
        ok = false;
      } else {
        entry.detachListenerState = 'removalPending';
        try {
          entry.wc.debugger.removeListener('detach', entry.detachListenerFn);
          entry.detachListenerFn = null;
          entry.detachListenerState = 'removed';
        } catch (_) {
          entry.detachListenerState = 'removalFailed';
          recordError('cdp_detach_listener_remove_failed', { tab: entry.tabId });
          ok = false;
        }
      }
    }
    return ok;
  }

  /** 死亡/销毁 wc 的处置：监听器先摘；摘不成就保留全部所有权（绝不假装干净）。 */
  _disposeDeadEntry(wc) {
    const entry = this._cdpEntriesByWc.get(wc);
    if (!entry) return 'no-entry';
    // 已销毁的 wc 也要先做监听器处置 —— 这个返回值是权威：失败意味着回调可能还在派发。
    if (!this._disposeListener(entry)) return 'retained-listener';
    for (const [domain, attempt] of Array.from(entry.pending)) {
      if (entry.pending.get(domain) === attempt) {
        entry.pending.delete(domain);
        entry.domains.delete(domain);
        entry.acked.delete(domain);
        entry.poisoned.delete(domain);
      }
    }
    entry.ownedAttachment = false;
    this._releaseEntryRegistries(entry);
    return 'released';
  }

  _releaseEntryRegistries(entry) {
    try {
      // _cdpTabs 也按身份摘：_disposeDeadEntry 会从 _newCdpEntry 的死亡 wc 分支进
      // 来 —— 若当前 tab 指针就是本 entry 必须一并摘掉，否则登记表干净了却留下
      // 一个指向死 entry 的"现役"指针；同样绝不删后任 entry 的值。
      if (this._cdpTabs.get(entry.tabId) === entry) this._cdpTabs.delete(entry.tabId);
      if (entry.wc && this._cdpEntriesByWc.get(entry.wc) === entry) this._cdpEntriesByWc.delete(entry.wc);
      this._allCdpEntries.delete(entry);
    } catch (_) { /* WeakMap 摘除失败（wc 已死）不影响强集合的释放 */ }
  }

  /**
   * 唯一退休事务（§3A.8）：所有退役路径（视图替换 / 关 tab / 空闲拆除 / close）
   * 都走这里。pending 未决时保留所有权（不把 detach 当取消）；监听器摘除失败时
   * 保留 entry 等待同一个 fn 的重试。
   */
  _retireCdpEntry(tabId, entry, reason) {
    if (!entry || entry.disposing === true) return false;
    entry.disposing = true;
    try {
      if (this._cdpTabs.get(tabId) === entry) this._cdpTabs.delete(tabId);
      entry.retired = true;

      // 1. 先关派发并摘掉本 entry 自己的监听器，才允许 detach。
      const listenerGone = this._disposeListener(entry);
      // 2. watch/arming 记录只按 record 身份摘（绝不碰后任 entry 的）。
      this._dropWatchRecordIfOwned(tabId, entry, entry.wc);
      this._dropArmingRecordIfOwned(tabId, entry, entry.wc);
      if (!listenerGone) return 'retained-listener';   // 绝不假装 Disposed

      const st = this._wcState(entry.wc);
      // 3. 只 detach 本进程 own 的附件，且只在无在途 attempt 时。
      if (entry.ownedAttachment && st === 'alive' && entry.pending.size === 0) {
        try {
          entry.wc.debugger.detach();
          entry.ownedAttachment = false;
          entry.detachFailed = false;
        } catch (_) {
          entry.detachFailed = true;
          recordError('cdp_detach_failed', { tab: tabId, note: 'ownership retained' });
          return 'retained-detach';
        }
      }
      if (entry.detachFailed === true) return 'retained-detach';

      // 4. attempt 可能还在跑、或所有权状态未知 → 保留 entry（退休但留在 per-wc registry）。
      if (st !== 'dead' && entry.pending.size > 0) return 'retired-pending';
      if (st === 'unknown' && entry.ownedAttachment) return 'retained-unknown';
      if (entry.cleanupFailed === true) return 'retained-cleanup';

      // 5. 无在途、无所有权义务：释放两个 registry。
      this._releaseEntryRegistries(entry);
      return 'disposed';
    } finally {
      entry.disposing = false;
    }
  }

  /** 退休 entry 的最后一条 pending 结清后的收尾（§3A.3/§3A.8）。 */
  _finalizeRetiredEntry(entry) {
    if (!entry || !entry.retired || entry.pending.size > 0) return false;
    // 此前的摘除失败**不**阻塞重试；只有可证实的物理状态或无关失败才保留。
    if (entry.detachFailed === true) return false;
    if (entry.cleanupFailed === true) return false;
    if (entry.ownedAttachment && this._wcState(entry.wc) === 'unknown') return false;

    if (!this._disposeListener(entry)) return false;
    const st = this._wcState(entry.wc);
    if (entry.ownedAttachment && st === 'alive') {
      try {
        entry.wc.debugger.detach();
        entry.ownedAttachment = false;
      } catch (_) {
        entry.detachFailed = true;
        recordError('cdp_detach_failed', { tab: entry.tabId });
        return false;
      }
    }
    if (entry.ownedAttachment && st === 'unknown') return false;
    if (st === 'dead') entry.ownedAttachment = false;

    this._releaseEntryRegistries(entry);
    return true;
  }

  /** unknown → alive 的显式恢复（P2-10-02）：先核对 isAttached，绝不盲 attach。 */
  _tryRecoverUnknown(wc) {
    const existing = this._cdpEntriesByWc.get(wc);
    if (!existing || existing.ownedAttachment !== true) return 'no-entry';
    if (this._wcState(wc) !== 'alive') return 'retained-unknown';
    if (existing.pending.size > 0) return 'retained-pending';
    if (!this._disposeListener(existing)) return 'retained-listener';
    try {
      if (wc.debugger.isAttached()) wc.debugger.detach();
      existing.ownedAttachment = false;
    } catch (_) {
      existing.detachFailed = true;
      return 'retained-detach';
    }
    this._releaseEntryRegistries(existing);
    return 'recovered';
  }

  /**
   * 唯一的 attempt 记账清理入口（§3A.4(f)）。身份 = pending **record 对象** +
   * entry 的 wc 对象 / wcId / generation；attemptId 只进日志，永不参与判定。
   * 退休 entry 只能清理它自己，永远碰不到后任。
   */
  _cleanupAttempt(tabId, entry, domain, attempt, event) {
    try {
      const current = this._cdpTabs.get(tabId) === entry;
      const retired = entry.retired === true && this._cdpEntriesByWc.get(entry.wc) === entry;
      if (!current && !retired) return 'stale-entry';
      if (!attempt) return 'stale-attempt';
      if (!entry.wc || !attempt.wc || entry.wc !== attempt.wc
          || entry.wcId !== attempt.wcId) {
        if (entry.pending.get(domain) === attempt) entry.pending.delete(domain);
        return 'stale-wc';
      }
      if (entry.generation !== attempt.generation) return 'stale-generation';
      // record 对象身份是唯一权威；attemptId 只用于日志。
      if (entry.pending.get(domain) !== attempt) return 'stale-attempt';

      const managed = ACK_MANAGED_DOMAINS.has(domain);

      if (event === 'fulfilled') {
        // 被放弃的 attempt 迟到 fulfill **绝不**补写 acked（不造伪回执）。
        if (!attempt.abandoned && current && managed) entry.acked.add(domain);
        entry.pending.delete(domain);
        entry.poisoned.delete(domain);
        // F-2：被放弃 attempt 的迟到结清 = 已确认结算的失败 → 发放一次性重试许可。
        if (managed && attempt.abandoned && entry.armRequested === true) {
          entry.armRetryPermit = true;
        }
      } else if (event === 'timeout') {
        entry.poisoned.add(domain);              // pending **故意保留**
      } else {                                    // 'rejected' | 'sync-throw' | 'non-thenable'
        entry.pending.delete(domain);
        // legacy 撤销记账适用于所有域：enable 失败下次重试（旧行为保留）。
        entry.domains.delete(domain);
        if (managed) entry.acked.delete(domain);
        entry.poisoned.delete(domain);
        // F-2：普通 rejection 同样是一次已确认结清 → 发放一次性重试许可。
        if (managed && entry.armRequested === true) entry.armRetryPermit = true;
      }

      // Page watch/arming records belong to the Page attempt. An unrelated domain
      // settling on the live entry must not invalidate that independent readiness.
      // A retired entry still releases its own records when any pending attempt settles.
      if (domain === 'Page' || retired) {
        this._dropWatchRecordIfOwned(tabId, entry, entry.wc);
        this._dropArmingRecordIfOwned(tabId, entry, entry.wc);
      }
      if (entry.retired && entry.pending.size === 0) this._finalizeRetiredEntry(entry);
      return 'cleaned';
    } catch (_) {
      // 清理自身抛错：保留所有权并把失败亮给 close/生命周期，绝不假装清干净。
      try {
        entry.cleanupFailed = true;
        entry.poisoned.add(domain);
        if (entry.retired || this._cdpTabs.get(tabId) !== entry) entry.retired = true;
        if (!this._allCdpEntries.has(entry)) this._allCdpEntries.add(entry);
      } catch (_e) {}
      return 'cleanup-failed';
    }
  }

  /** 超时（预算耗尽）路径：标 abandoned + poisoned；pending 保留，绝不重叠新 attempt。 */
  _markAttemptAbandoned(tabId, entry, domain, attempt) {
    const current = this._cdpTabs.get(tabId) === entry;
    const retired = entry.retired === true && this._cdpEntriesByWc.get(entry.wc) === entry;
    if (!current && !retired) return false;
    if (entry.pending.get(domain) !== attempt) return false;
    if (attempt.wc !== entry.wc || attempt.wcId !== entry.wcId
        || attempt.generation !== entry.generation) return false;
    attempt.abandoned = true;
    entry.poisoned.add(domain);
    return true;
  }

  _setWatchRecord(tabId, wc, entry) {
    // 只有"本 tabId 的现役 entry 且由这个活 wc 持有"才能拥有盯梢记录。
    if (this._cdpTabs.get(tabId) !== entry) return false;
    if (!wc || entry.wc !== wc || entry.wcId !== wc.id || this._wcState(wc) !== 'alive') return false;
    this._dialogWatched.set(tabId, { wc, wcId: wc.id, entry, hooked: true });
    return true;
  }

  _dropWatchRecordIfOwned(tabId, entry, wc) {
    const rec = this._dialogWatched.get(tabId);
    if (!rec) return false;
    if (rec.entry !== entry) return false;            // 绝不摘新 entry 的记录
    if (wc && rec.wc !== wc) return false;            // 绝不摘别的 wc 的记录
    this._dialogWatched.delete(tabId);
    return true;
  }

  _dropArmingRecordIfOwned(tabId, entry, wc) {
    const rec = this._dialogWatchArming.get(tabId);
    if (!rec) return false;
    if (rec.entry !== entry) return false;
    if (wc && rec.wc !== wc) return false;
    this._dialogWatchArming.delete(tabId);
    return true;
  }

  /** wc 绑定的"已盯住"判定（§3A.4(d)）：记录、wc、现役 entry 三者必须同身。 */
  _isDialogWatched(tabId, view) {
    const rec = this._dialogWatched.get(tabId);
    const wc = view && view.webContents;
    if (!rec || !wc) return false;
    return rec.wc === wc && this._wcState(wc) === 'alive' && rec.wcId === wc.id
      && rec.hooked === true && this._cdpTabs.get(tabId) === rec.entry;
  }

  /** 持久成功态（P1-13-02 / T-ATT-78）：arming record 早已删除后，warm 请求仍从这里读到 true。 */
  _isArmingComplete(entry, wc, tabId) {
    return !!entry && this._cdpTabs.get(tabId) === entry && entry.wc === wc
      && entry.wcId === wc.id && entry.listener === true && entry.listenerState === 'installed'
      && entry.rollbackPending !== true && entry.acked.has('Page')
      && !entry.pending.has('Page') && !entry.poisoned.has('Page')
      && this._isDialogWatched(tabId, { webContents: wc });
  }

  /**
   * 唯一的补装启动器（§3A.4(c)）：唯一把 armRequested 从 false 翻成 true 的人，
   * 唯一创建并发布 arming record 的人。record 在 _armDialogWatch 第一个 await 之前
   * 就同步存在，并发请求必然拿到同一条 promise。
   */
  _startArming(tabId, entry) {
    if (!entry || this._cdpTabs.get(tabId) !== entry) return null;
    const wc = entry.wc;
    if (!wc || entry.wcId !== wc.id || this._wcState(wc) !== 'alive') return null;
    if (entry.retired === true || entry.disposing === true) return null;
    let rec = this._dialogWatchArming.get(tabId);
    if (rec && rec.entry === entry && rec.wc === wc) return rec.promise; // 在途复用
    if (rec) this._dropArmingRecordIfOwned(tabId, rec.entry, rec.wc);    // 只清过期 entry 的
    if (this._isArmingComplete(entry, wc, tabId)) return Promise.resolve(true);
    if (entry.pending.has('Page')) return null;   // F-2：绝不与在途 attempt 重叠
    if (entry.poisoned.has('Page')) return null;
    if (entry.armRequested === true) {
      // F-2：上一发 Page 尝试确认结清后发放的一次性许可。armRequested 单调
      // （false → true），重试绝不重置它；许可用完即焚。
      if (entry.armRetryPermit !== true) return null;
      entry.armRetryPermit = false;
    } else {
      // 原子声明：所有闸门都过了，promote 永远不会被自家 flag 拒掉（P1-14-02）。
      entry.armRequested = true;
    }
    let resolveRecord;
    rec = { wc, wcId: wc.id, entry, settled: false,
            promise: new Promise((resolve) => { resolveRecord = resolve; }),
            resolve: resolveRecord };
    this._dialogWatchArming.set(tabId, rec);       // 任何 await 之前先可见
    (async () => {
      let ok = false;
      try { ok = await this._armDialogWatch(tabId, { webContents: wc }, rec); }
      catch (err) {
        recordError('cdp_arming_failed', { tab: tabId, message: String(err && err.message).slice(0, 300) });
        entry.armFailure = 'async-throw';
        ok = false;
      } finally {
        rec.settled = true;
        rec.resolve(ok === true);                  // 永不产生 unhandled rejection
        if (this._dialogWatchArming.get(tabId) === rec) this._dialogWatchArming.delete(tabId);
      }
    })().catch(() => {
      rec.settled = true;
      rec.resolve(false);
      if (this._dialogWatchArming.get(tabId) === rec) this._dialogWatchArming.delete(tabId);
    });
    return rec.promise;
  }

  /** 已发布的 arm:false entry 的在位晋升：同一 entry、同一监听器、绝不二次 attach。 */
  _promoteEntryArming(tabId, entry) {
    if (!entry || this._cdpTabs.get(tabId) !== entry) return false;
    const wc = entry.wc;
    if (!wc || entry.wcId !== wc.id || this._wcState(wc) !== 'alive') return false;
    if (this._isArmingComplete(entry, wc, tabId)) return true;   // 已确认
    if (entry.poisoned.has('Page')) return false;                // 不盲目重启
    const rec = this._dialogWatchArming.get(tabId);
    if (rec && rec.entry === entry && rec.wc === wc) return true; // 同一条 promise
    if (entry.armRequested === true && entry.armRetryPermit !== true) return false; // 上一次已失败（结清许可除外）
    // 这里**不**置 armRequested：_startArming 是那个翻位的唯一声明者（P1-14-02）。
    return this._startArming(tabId, entry) !== null;
  }

  /**
   * 唯一的补装请求路径（§3A.4(c)）：_ensurePageReady / executeAction 外沿 /
   * 导航钩子都从这里进。返回 promise 或 null；null = 现在不 ready，
   * **绝不**对已确认的 entry 返回 null（warm 短路在 in-flight map 之前）。
   */
  _requestEntryArming(tabId, view) {
    const v = view || this._getView(tabId);
    const wc = v && v.webContents;
    if (!wc || this._wcState(wc) !== 'alive') return null;
    let entry = this._cdpTabs.get(tabId);
    if (!entry || entry.wc !== wc || entry.wcId !== wc.id) {
      entry = this._newCdpEntry(tabId, wc, { arm: true }); // 工厂启动唯一一次补装
      if (!entry) entry = this._cdpEntriesByWc.get(wc) || null;
      if (!entry || entry.wc !== wc) return null;
    }
    if (this._isArmingComplete(entry, wc, tabId)) return Promise.resolve(true); // warm
    if (entry.poisoned.has('Page')) return null;
    const rec = this._dialogWatchArming.get(tabId);
    if (rec && rec.entry === entry && rec.wc === wc) return rec.promise;        // 在途
    if (entry.armRequested === true && entry.armRetryPermit !== true) return null; // 失败过；不盲启（结清许可除外）
    if (!this._promoteEntryArming(tabId, entry)) return null;                   // arm:false 晋升
    const started = this._dialogWatchArming.get(tabId);
    return started && started.entry === entry && started.wc === wc ? started.promise : null;
  }

  /**
   * 私有 Ready 闸（§3A.4(e)）：每个有资格的快路径动作在探针/任何 sendCommand 之前
   * 必须通过。绝不裸 await enable promise —— 只 await 有界（预算内）的 arming 结果，
   * 所以"永不返回的命令"也只损失预算、不挂死动作。
   */
  async _ensurePageReady(tabId, view) {
    // T-ATT-39：isDestroyed() 抛错 = wc 状态**未知** —— 绝不让这个异常从 Ready 路径
    // 逃出去，也绝不 attach/detach/建新 entry。一切存活判断经 _wcState（内部
    // try/catch 归一为 'unknown'）→ 一律 fail-closed not-ready。
    let wc = null;
    try {
      wc = view && view.webContents;
    } catch (_) {
      return { ready: false, reason: 'no-view' };
    }
    if (!wc) return { ready: false, reason: 'no-view' };
    if (this._wcState(wc) !== 'alive') return { ready: false, reason: 'wc-unknown' };
    let wcId;
    try {
      wcId = wc.id;
    } catch (_) {
      return { ready: false, reason: 'wc-unknown' };
    }
    const sameView = () => {
      const cur = this._getView(tabId);
      return !!cur && cur.webContents === wc && this._wcState(wc) === 'alive' && wc.id === wcId;
    };
    try {
      const entry0 = this._cdpTabs.get(tabId);
      if (entry0 && entry0.wc === wc && entry0.poisoned && entry0.poisoned.has('Page')) {
        return { ready: false, reason: 'page-poisoned' };
      }
      // 旧 wc 名下的中毒 entry 不得牵连本 wc：创建前置只负责安全退役/建档，
      // 绝不直接发 Page.enable（F-2：enable 只能由 arming 记录路径发出）。
      this._ensureCdp(tabId, view, 'Page', { createOnly: true });
      // 唯一工厂请求路径：无 entry 时以 {arm:true} 创建；arm:false 在位时幂等晋升。
      const arming = this._requestEntryArming(tabId, view);
      if (!arming) return { ready: false, reason: 'arming-unavailable' };
      const armed = await arming;
      if (!sameView()) return { ready: false, reason: 'view-replaced' };
      const entry = this._cdpTabs.get(tabId);
      if (!entry || entry.wc !== wc) return { ready: false, reason: 'entry-not-owned' };
      if (entry.listener !== true || entry.listenerState !== 'installed'
          || entry.rollbackPending === true) {
        return { ready: false, reason: 'listener-missing' };
      }
      if (entry.poisoned.has('Page')) return { ready: false, reason: 'page-poisoned' };
      if (entry.pending.has('Page')) return { ready: false, reason: 'page-enabling' };
      if (!entry.acked.has('Page')) return { ready: false, reason: 'page-not-acked' };
      if (!armed) return { ready: false, reason: 'page-not-confirmed' };
      if (!this._isDialogWatched(tabId, view)) return { ready: false, reason: 'dialog-not-watched' };
      if (!wc.debugger.isAttached()) return { ready: false, reason: 'detached' };
      return { ready: true, wc, wcId };
    } catch (_) {
      return { ready: false, reason: 'ready-check-failed' };
    }
  }

  /**
   * 目标感知闸（提案 §3A.6 顺序 + §4 资格判定）。只对有资格的顶层 `e:` 动作调用。
   *
   * 返回三态，严格区分（不能合并）：
   *   'fast'   —— Ready 成功 → 恰好一次探针 → 探针后复核通过 → DTO 判定唯一
   *               data-ai-id 命中 → 调用方跳过 AX/DOM 准备直接动作；
   *   'legacy' —— Ready 成功且探针**确实跑过**、但 DTO 不合格/不确定/抛错：
   *               调用方走原样的 _ensureAxHandles + findRefExpr 旧路线；
   *   'closed' —— Ready 失败、或探针后身份/Ready 复核失败：fail-closed，调用方
   *               不得发探针/Runtime/Input，也不得做 AX/DOM CDP 准备，只走
   *               既有的非 CDP preload 兜底或如实失败路径。
   */
  async _targetAwareGate(view, action, target, tid, opts = {}) {
    // Existing callers keep the compact string contract. Click requests opt into
    // a structured decision so a fail-closed result can explain *why* readiness
    // failed without weakening the gate or leaking raw exception details.
    const decision = (mode, reason) => opts.diagnostics === true
      ? { mode, ...(reason ? { reason: String(reason).slice(0, 64) } : {}) }
      : mode;
    if (!FAST_PATH_ACTIONS.has(action)) return decision('legacy');
    if (!/^e:/.test(String(target || ''))) return decision('legacy');
    // 1. Ready gate: every not-ready state fails closed before probe or CDP work.
    const ready = await this._ensurePageReady(tid, view);
    if (!ready || ready.ready !== true) {
      return decision('closed', ready && ready.reason ? ready.reason : 'not-ready');
    }
    const wc = ready.wc;
    const wcId = ready.wcId;
    const dbg = wc.debugger;
    // 2. Exactly one probe: use the captured wc.debugger (never re-resolve a new
    // view mid-transaction). A failed/uncertain probe is legacy, never a second probe.
    let dto = null;
    try {
      const r = await withDeadline(
        dbg.sendCommand('Runtime.evaluate', {
          expression: probeRefExpr(JSON.stringify(String(target))),
          returnByValue: true,
        }),
        1500,
        'er010b_probe'
      );
      const v = r && r.result && r.result.value;
      if (v && typeof v === 'object') dto = v;
    } catch (_) { dto = null; } // Probe ran but is uncertain → legacy; never issue a second probe.
    // 3. Revalidate captured view/entry/listener/acked/pending/poisoned/watch/attachment
    // after the probe. Any change is fail-closed, not legacy. Keep this in one guarded
    // boundary: a throwing getter or ownership check must never escape into input.
    try {
      const cur = this._getView(tid);
      const viewOk = !!cur && cur.webContents === wc && this._wcState(wc) === 'alive'
        && wc.id === wcId;
      if (!viewOk) return decision('closed', 'view-replaced');
      const entry = this._cdpTabs.get(tid);
      if (!entry) return decision('closed', 'entry-not-owned');
      if (entry.wc !== wc || entry.wcId !== wcId) return decision('closed', 'view-replaced');
      if (entry.listener !== true || entry.listenerState !== 'installed'
          || entry.rollbackPending === true) return decision('closed', 'listener-missing');
      if (entry.poisoned.has('Page')) return decision('closed', 'page-poisoned');
      if (entry.pending.has('Page')) return decision('closed', 'page-enabling');
      if (!entry.acked.has('Page')) return decision('closed', 'page-not-acked');
      if (!this._isDialogWatched(tid, cur)) return decision('closed', 'dialog-not-watched');
      if (!dbg.isAttached()) return decision('closed', 'detached');
    } catch (_) {
      return decision('closed', 'post-probe-check-failed');
    }
    // 4. Fast-path qualification: one global data-ai-id match, still connected.
    if (dto && dto.found === true && dto.count === 1
        && dto.matchedBy === 'data-ai-id' && dto.connected === true) {
      return decision('fast');
    }
    return decision('legacy');
  }

  _ensureCdp(tabId, view, domain, opts = {}) {
    // ER-010B §3A.3 十四步序列。概要：
    //   校验 wc → （缺 entry 则工厂创建，arm:true）→ 外主校验（他人 entry 先退休）→
    //   poisoned/cleanupFailed 拒发 → acked 短路 → 在途共享（托管域）/legacy 去重 →
    //   同步 throw / 非 thenable 的身份化清理 → 创建 attempt → 结清 handler → 返回裸 promise。
    const managed = ACK_MANAGED_DOMAINS.has(domain);
    // 1. 解析并校验 wc（活着、没销毁）。
    let wc = null;
    try { wc = view && view.webContents; } catch (_) { return undefined; }
    if (!wc || !wc.debugger || this._wcState(wc) !== 'alive') return undefined;
    // 2. 无 entry → 工厂创建（attach/监听/发布/补装都归工厂事务）。
    let entry = this._cdpTabs.get(tabId);
    let factoryCreated = false;
    if (!entry) {
      entry = this._newCdpEntry(tabId, wc, { arm: true });
      if (!entry) return undefined;
      factoryCreated = true;
    }
    // 5. entry 属于别的 wc：绝不写进别人的 entry。退休它，再为当前 wc 建新 entry。
    if (entry.wc !== wc) {
      this._retireCdpEntry(tabId, entry, 'view-replaced');
      entry = this._newCdpEntry(tabId, wc, { arm: true });
      if (!entry) return undefined;
      factoryCreated = true;
    }
    // 6. poisoned：绝不与被放弃的 attempt 重叠发命令。
    if (entry.poisoned.has(domain)) return undefined;
    // 6b. 清理失败过的 entry 不许再当现役用；留给 close()/清理枚举（P3-10-01）。
    if (entry.cleanupFailed === true) return undefined;
    // 7. 托管域已 acked 且无在途：不再发第二条 enable。
    if (managed && entry.acked.has(domain) && !entry.pending.has(domain)) return undefined;
    // 8. 在途 attempt：
    if (entry.pending.has(domain)) {
      // 托管域（Page）：所有调用方共享同一条 attempt promise（不重复发）。
      if (managed) return entry.pending.get(domain).promise;
      // legacy 域：保持旧语义 —— 第二个调用方看到 domains 已登记，拿 undefined。
      return undefined;
    }
    // 9. domains 有登记但无 acked 也无 pending：
    if (entry.domains.has(domain)) {
      if (managed) {
        entry.domains.delete(domain);   // 只删托管域的陈旧请求登记；legacy 记账不碰
      } else {
        return undefined;               // legacy 去重（domains 是 legacy 的成功账本）
      }
    }
    // 9b. F-1：本次调用由工厂新建的 arm:true entry —— 工厂自带的补装就是本次唯一
    //     的 Page.enable 尝试。走到这里说明它没有可共享的在途 promise（同步 throw /
    //     非 thenable / 未启动），外层绝不再补发第二条。
    if (factoryCreated && managed) return undefined;
    // 9c. F-2：_ensurePageReady 的创建前置（createOnly）只建档/退役/共享在途，
    //     绝不直接发 enable —— Page.enable 只允许由 arming 记录路径
    //     （_armDialogWatch → _ensureCdp）发出。
    if (opts.createOnly === true && managed) {
      const inflight = entry.pending.get(domain);
      return inflight ? inflight.promise : undefined;
    }
    // 10. sendCommand 独立 try：同步 throw 做身份化清理后返回 undefined（row 9），
    //     绝不留半条域记录给外层 catch 吞掉。
    let p;
    try {
      p = wc.debugger.sendCommand(domain + '.enable');
    } catch (e) {
      try {
        if (this._cdpTabs.get(tabId) === entry) {
          entry.pending.delete(domain);
          entry.domains.delete(domain);
          if (managed) entry.acked.delete(domain);
          entry.poisoned.delete(domain);
          // F-2（Controller 澄清）：同步 throw / 非 thenable 已确认结清，但许可
          // **不得**在本次请求内被消费 —— 发放推迟到当前调用栈展开之后，只允许
          // 下一次独立的 Page-ready 请求消费；同一次 _ensurePageReady / 失败动作
          // 绝不内联重试。armRequested 保持单调，不在这里重置。
          if (managed && entry.armRequested === true) {
            Promise.resolve().then(() => {
              if (this._cdpTabs.get(tabId) === entry
                  && !entry.pending.has(domain) && !entry.poisoned.has(domain)
                  && entry.armRequested === true) {
                entry.armRetryPermit = true;
              }
            });
          }
        }
      } catch (_e) {}
      recordError('cdp_enable_sync_failed', {
        tab: tabId, domain,
        message: String((e && e.message) || e).slice(0, 300),
        note: 'sendCommand 同步抛错：不记任何域账，下次调用重试',
      });
      return undefined;
    }
    // 11. 非 thenable：同样清理（row 10），"登记过"绝不被当成"启用成功"。
    if (!p || typeof p.then !== 'function') {
      try {
        if (this._cdpTabs.get(tabId) === entry) {
          entry.pending.delete(domain);
          entry.domains.delete(domain);
          if (managed) entry.acked.delete(domain);
          entry.poisoned.delete(domain);
          // F-2（Controller 澄清）：同步 throw / 非 thenable 已确认结清，但许可
          // **不得**在本次请求内被消费 —— 发放推迟到当前调用栈展开之后，只允许
          // 下一次独立的 Page-ready 请求消费；同一次 _ensurePageReady / 失败动作
          // 绝不内联重试。armRequested 保持单调，不在这里重置。
          if (managed && entry.armRequested === true) {
            Promise.resolve().then(() => {
              if (this._cdpTabs.get(tabId) === entry
                  && !entry.pending.has(domain) && !entry.poisoned.has(domain)
                  && entry.armRequested === true) {
                entry.armRetryPermit = true;
              }
            });
          }
        }
      } catch (_e) {}
      recordError('cdp_enable_unconfirmed', {
        tab: tabId, domain,
        note: 'sendCommand 未返回 promise：无法确认启用结果，不记任何域账',
      });
      return undefined;
    }
    // 12. attempt 记录：抓同一条 promise、entry 当时的 wc/wcId/generation。
    const attempt = {
      attemptId: ++entry.nextAttemptId,
      generation: entry.generation,
      promise: p, wc, wcId: entry.wcId, abandoned: false,
    };
    entry.domains.add(domain);
    entry.pending.set(domain, attempt);
    // 13. 结清 handler（独立 reaction；导数 promise 吞掉，裸 promise 留给等待方）。
    //     acked 只在这里、只在 fulfilled + 现役 + 未放弃 + 托管域时写入。
    const settled = p.then(
      () => { this._cleanupAttempt(tabId, entry, domain, attempt, 'fulfilled'); },
      (e) => {
        this._cleanupAttempt(tabId, entry, domain, attempt, 'rejected');
        recordError('cdp_enable_failed', {
          tab: tabId, domain,
          message: String((e && e.message) || e).slice(0, 300),
          note: 'CDP 域启用失败，已撤销记账（下次调用会重试）',
        });
        throw e;   // 让等待方（有界 await）如常观察到 rejection
      }
    );
    settled.catch(() => {});
    // 14. 返回裸 promise（同一批调用方共享）。
    return p;
  }

  /**
   * 把浏览器身份交给内核：UA + UA-CH 元数据 + Accept-Language 一次下发。
   *
   * 为什么不能只靠 webContents.setUserAgent：那条改的**只有 UA 字符串**，
   * 内核的 client hints 仍按自己那一套算。实测（2026-11-01，postman-echo）：
   * 文档导航请求里 sec-ch-ua 三个头**一个都不发**，而同页 fetch 却发
   * `"Chromium";v="130"`（没有 Google Chrome 品牌），UA 却写着
   * `Macintosh … Chrome/130.0.0.0` —— UA / 头 / 页面 JS 三处各说一套。
   * CDP 这条带上 userAgentMetadata，由内核同时供给 header 与
   * navigator.userAgentData，不需要往页面 world 注入任何脚本。
   *
   * 时序：命令在 renderer 刚就绪时**响应回不来**（本文件多处踩过），所以
   * 发了不等；生效与否由 ui.server_info 的 identity 字段暴露，不靠猜。
   */
  _applyIdentity(tabId, view) {
    try {
      const wc = view.webContents;
      if (!wc || wc.isDestroyed() || typeof wc.debugger?.sendCommand !== 'function') return false;
      if (!this._cdpTabs.has(tabId)) {
        // ER-010B §3A.4(a)：创建统一走 entry 工厂（arm:true → 发布后启动唯一一次补装）。
        // 工厂返回 null 时（同一活 wc 已有保留 entry / 监听器回滚未证实），若那是本 wc
        // 的 arm:false entry，则按工厂契约在位晋升，绝不另立第二条 entry/监听器。
        const created = this._newCdpEntry(tabId, wc, { arm: true });
        if (!created) {
          const existing = this._cdpEntriesByWc.get(wc);
          if (existing && existing.wc === wc && existing.armRequested === false) {
            this._promoteEntryArming(tabId, existing);
          }
        }
      }
      let locale = '';
      try { locale = app.getLocale(); } catch (_) { /* app 未就绪：Accept-Language 走内核默认 */ }
      const p = wc.debugger.sendCommand('Network.setUserAgentOverride', {
        userAgent: config.identity.userAgent,
        acceptLanguage: identityUtil.acceptLanguageOf(locale),
        userAgentMetadata: config.identity.metadata,
      });
      if (p && typeof p.catch === 'function') {
        p.catch((e) => recordError('identity_override_failed', {
          tab: tabId,
          message: String((e && e.message) || e).slice(0, 300),
          note: 'UA-CH 元数据未生效，页面读到的 navigator.userAgentData 会与 UA 不一致',
        }));
      }
      this._identityApplied.add(tabId);
      return true;
    } catch (e) {
      recordError('identity_override_failed', {
        tab: tabId,
        message: String((e && e.message) || e).slice(0, 300),
        note: 'CDP 会话没建起来，身份只落到 webContents.setUserAgent 那一层',
      });
      return false;
    }
  }

  /**
   * 当前身份 + 已下发到内核的 tab 列表。ui.server_info 用它回答
   * "这一版到底有没有把 UA-CH 送进去"，而不是让人去猜 UA 与 hints 是否同源。
   */
  identityInfo() {
    const md = config.identity.metadata;
    return {
      user_agent: config.identity.userAgent,
      // 身份层是否真的挂上了（AI_BROWSER_IDENTITY=0 时是 false，内核用自己的那份）。
      // 二分定位时必须先看这一行，否则"关掉身份再试"会被读成"身份没生效"。
      identity_override: config.identityEnabled === true,
      chrome_version: config.identity.chromeVersion,
      // 声称版本与真实内核版本**分开报**：二分实验（AI_BROWSER_CHROME_VERSION）
      // 改了前者，诊断口必须让人一眼看出这一发是"声称 156、内核还是 130"。
      claimed_version: config.identity.claimedVersion,
      // 'chromium' = 只报 Chromium（线上默认）；'chrome' = 冒名 Google Chrome（只用于对照实验，
      // 这个形状下 Google 登录必被拒，见 identityInfo 上面那段与 shared/browser_identity.cjs）。
      brands_mode: config.identity.brands_mode,
      // UA 里的产品 token。空串意味着这条 UA 是一条"纯 Chrome"——Google 登录会按
      // Chrome 的自证标准判（rrk=46）。这一行让"UA 被自定义掉了 token"一眼可查。
      product_token: config.identity.product || '',
      platform: md.platform,
      platform_version: md.platformVersion,
      // brands 可能是 undefined（内核大版本不在 GREASE 表里就不下发），诊断口不许因此抛错。
      brands: (md.brands || []).map((b) => `${b.brand};v="${b.version}"`),
      override_applied_tabs: Array.from(this._identityApplied),
      // 导航请求的 sec-ch-ua* 由 webRequest 出口补（内核不发，见 uaClientHintsOf
      // 注释）。这两条让"补没补上、补了多少次"可查，不靠猜。
      navigation_hints_bridge: this._clientHintBridge === true,
      navigation_hints_added: this._clientHintAdded || 0,
      // 高熵头按授权发：这一条报"哪些 origin 被服务端授权过"，配合
      // tools/_oneoff/wire_product.cjs（读服务器收到的头）能直接看出补没补上。
      accept_ch_origins: (this._acceptChGrants && this._acceptChGrants.keys()) || [],
    };
  }

  // 抓包用的 Network 域：默认在 tab 创建后、首个导航前启用。
  // Network.enable 必须显式带 maxPostDataSize，否则 Chromium 可能不内联
  // request.postData（POST 请求体就拿不到，只能靠 getRequestPostData 补）。
  // 实验参数（durable messages / buffer size）在部分 Chromium 上不支持，
  // 逐个降级，最后一档是裸 Network.enable。
  _ensureNetworkCapture(tabId, view) {
    const cfg = this.networkMonitor.tabConfig(tabId);
    if (!cfg.enabled) return;
    try {
      const wc = view.webContents;
      // ER-010B §3A.4(a)：创建统一走 entry 工厂，且**必须 arm:false** ——
      // 抓包路径不装对话框盯梢（legacy 行为保留）。工厂返回 null（同一活 wc 已有
      // 保留 entry / close 冻结 / wc 死亡）就整段放弃启用，绝不 attach 第二次。
      if (!this._cdpTabs.has(tabId) || this._cdpTabs.get(tabId).wc !== wc) {
        const cur = this._cdpTabs.get(tabId);
        if (cur && cur.wc !== wc) this._retireCdpEntry(tabId, cur, 'view-replaced');
        const created = this._newCdpEntry(tabId, wc, { arm: false });
        if (!created) return;
      }
      const entry = this._cdpTabs.get(tabId);
      if (!entry || entry.wc !== wc) return;
      if (entry.domains.has('Network')) return;
      const attempts = [
        {
          maxPostDataSize: MAX_POST_DATA_SIZE,
          maxTotalBufferSize: 32 * 1024 * 1024,
          maxResourceBufferSize: 8 * 1024 * 1024,
          enableDurableMessages: true,
        },
        { maxPostDataSize: MAX_POST_DATA_SIZE },
        {},
      ];
      this.networkMonitor.setBodyFetcher(tabId, async (requestId, kind) => {
        if (!wc.debugger || typeof wc.debugger.isAttached !== 'function' || !wc.debugger.isAttached()) return null;
        if (kind === 'request') {
          const r = await wc.debugger.sendCommand('Network.getRequestPostData', { requestId });
          if (!r || r.postData == null) return null;
          // multipart 的文件字节 CDP 不保证给出 —— 如实标 incomplete。
          return { data: r.postData, complete: true };
        }
        const r = await wc.debugger.sendCommand('Network.getResponseBody', { requestId });
        if (!r) return null;
        return { data: r.body || '', base64Encoded: !!r.base64Encoded, complete: true };
      });
      const tryEnable = (i) => {
        if (i >= attempts.length) return;
        Promise.resolve(wc.debugger.sendCommand('Network.enable', attempts[i]))
          .then(() => { entry.domains.add('Network'); })
          .catch(() => tryEnable(i + 1));
      };
      tryEnable(0);
    } catch (e) { /* mid-navigation / already attached; skip */ }
  }

  _teardownCdpIfIdle() {
    // 抓包默认开启时 debugger 是常驻资源，不能因为最后一个订阅者离开就 detach，
    // 否则后续 ui.network_list 拿不到任何东西。
    if (NETWORK_CAPTURE_DEFAULT) return;
    if (this._networkSubscribers.size > 0 || this._runtimeSubscribers.size > 0) return;
    // ER-010B §3A.8：退役统一走唯一退休事务（快照遍历，**绝不 clear()**）。
    // 带 pending Page attempt 的 entry 是"退休并保留所有权"，不是 detach 假装取消；
    // 它留在 _cdpEntriesByWc 里，同一活 wc 在 attempt 结清前拿不到第二个 entry，
    // 因此不可能对同一个 wc 发出第二条 Page.enable（T-ATT-28）。
    for (const [tabId, entry] of Array.from(this._cdpTabs.entries())) {
      this._retireCdpEntry(tabId, entry, 'idle-teardown');
    }
  }

  async _startNetworkMonitor(sessionId) {
    if (this._networkSubscribers.has(sessionId)) return;
    this._networkSubscribers.add(sessionId);
    for (const [tabId, view] of this.tabs) this._ensureNetworkCapture(tabId, view);
  }

  async _startRuntimeMonitor(sessionId) {
    if (this._runtimeSubscribers.has(sessionId)) return;
    this._runtimeSubscribers.add(sessionId);
    for (const [tabId, view] of this.tabs) this._ensureCdp(tabId, view, 'Runtime');
  }

  _onCdpMessage(tabId, method, params, entry) {
    // 浏览器级对话框：**必须在最前面处理**，且不能受任何订阅条件限制 ——
    // 它决定这条 tab 会不会被永久冻结（见 _armDialogWatch 注释）。
    if (method === 'Page.javascriptDialogOpening') {
      this._handleDialogOpening(tabId, params, entry).catch(() => {});
      return;
    }
    if (method === 'Page.javascriptDialogClosed') {
      // F-4：按捕获 entry 身份再复核一次，陈旧 entry 绝不改新 tab 的状态。
      if (entry && this._cdpTabs.get(tabId) !== entry) return;
      this._openDialogs.delete(tabId);
      return;
    }
    // 抓包：请求侧（method / headers / POST body / initiator）与响应侧都落进
    // network_monitor；旧的网络事件推送行为保持不变。
    if (typeof method === 'string' && method.indexOf('Network.') === 0) {
      this._onNetworkCdpMessage(tabId, method, params, entry);
      return;
    }
    if (method === 'Runtime.bindingCalled') {
      // canvas hook 的上报通道。binding 名每 tab 随机，据此把载荷归到正确的 tab。
      const owner = this._canvasBindings.get(params && params.name);
      if (owner !== undefined && params && typeof params.payload === 'string') {
        try {
          this.canvasMonitor.ingest(owner, JSON.parse(params.payload));
        } catch (e) { /* 坏载荷不该影响页面，也不该冒到上层 */ }
      }
      return;
    }
    if (method === 'Runtime.exceptionThrown') {
      // CDP captures page main-world exceptions that preload window.onerror
      // (an isolated world) can never see under contextIsolation.
      const d = params.exceptionDetails || {};
      const ex = d.exception || {};
      this._broadcast('js_error', {
        text: d.text || '',
        message: (ex.description || ex.value) || d.text || '',
        url: d.url || '',
        lineNumber: d.lineNumber,
        columnNumber: d.columnNumber,
        tabId,
      });
    }
  }

  _onNetworkCdpMessage(tabId, method, params, entry) {
    // F-4：陈旧 entry 的网络事件绝不写入当前 tab 的抓包索引/广播。
    if (entry && this._cdpTabs.get(tabId) !== entry) return;
    const m = this.networkMonitor;
    switch (method) {
      case 'Network.requestWillBeSent': {
        const rec = m.onRequestWillBeSent(tabId, params);
        // 旧 getNetworkBody 的索引（结构保持 {url, tabId, finished}）。
        this._networkRequestMap.set(params.requestId, {
          url: rec ? rec.url : (params.request && params.request.url) || '',
          tabId,
          finished: false,
        });
        return;
      }
      case 'Network.requestWillBeSentExtraInfo':
        m.onRequestWillBeSentExtraInfo(tabId, params);
        return;
      case 'Network.responseReceivedExtraInfo':
        m.onResponseReceivedExtraInfo(tabId, params);
        return;
      case 'Network.dataReceived':
        m.onDataReceived(tabId, params);
        return;
      case 'Network.responseReceived': {
        m.onResponseReceived(tabId, params);
        const r = params.response || {};
        const entry = this._networkRequestMap.get(params.requestId);
        if (entry) entry.url = r.url;
        else this._networkRequestMap.set(params.requestId, { url: r.url, tabId, finished: false });
        this._broadcast('network_response', { url: r.url, status: r.status, statusText: r.statusText, mimeType: r.mimeType, tabId });
        return;
      }
      case 'Network.loadingFinished': {
        m.onLoadingFinished(tabId, params);
        const entry = this._networkRequestMap.get(params.requestId);
        if (entry) entry.finished = true;
        return;
      }
      case 'Network.loadingFailed': {
        m.onLoadingFailed(tabId, params);
        const requestId = params.requestId || '';
        const entry = this._networkRequestMap.get(requestId);
        const url = entry ? entry.url : requestId;
        this._broadcast('network_response', { url, status: 0, statusText: 'Failed', errorText: params.errorText || '', tabId });
        return;
      }
      default:
        return;
    }
  }

  // ==== 网络抓包查询（ui.network_list / get / clear / configure）====

  networkList(filter = {}) {
    return this.networkMonitor.list(filter);
  }

  async networkGet(networkId, opts = {}) {
    return await this.networkMonitor.get(networkId, opts);
  }

  networkClear(tabId) {
    const cleared = this.networkMonitor.clear(tabId);
    // 只清内存日志。浏览器 cache / cookie / storage 一概不动 —— 命名与响应都
    // 要避免被调用方误以为清了会话。
    return {
      ok: true,
      ...cleared,
      cleared_browser_cache: false,
      cleared_cookies: false,
      cleared_storage: false,
      scope: 'in_memory_request_log_only',
      warning: 'only the in-memory request log was cleared; browser cache, cookies and storage are untouched',
    };
  }

  networkConfigure(tabId, opts = {}) {
    // 上限只能由受控 env/config 改，调用方不能通过 WS 设成无限。
    const cfg = this.networkMonitor.configure(tabId, opts);
    if (cfg.enabled) {
      const view = this._getView(tabId);
      if (view) this._ensureNetworkCapture(tabId, view);
    }
    return {
      enabled: cfg.enabled,
      capture_bodies: cfg.capture_bodies,
      effective: cfg.enabled ? 'future_requests' : 'disabled',
      reload_required_for_initial_navigation: true,
      capabilities: {
        request_headers: true,
        request_body: true,
        durable_response_bodies: false,
        sensitive_headers_optin: this.networkMonitor.sensitiveAllowed,
      },
      limits: this.networkMonitor.captureInfo(tabId).limits,
      // 诊断用：淘汰优先级与当前占用。回答"我的 body 为什么是 evicted"。
      active_tab: this.networkMonitor.captureInfo(tabId).active_tab,
      body_bytes: this.networkMonitor.captureInfo(tabId).body_bytes,
      max_body_bytes: this.networkMonitor.captureInfo(tabId).max_body_bytes,
      note: 'retention limits are controlled by AI_BROWSER_NETWORK_* env only, never by this call',
    };
  }

  async _stopNetworkMonitor(sessionId) {
    if (!this._networkSubscribers.has(sessionId)) return;
    this._networkSubscribers.delete(sessionId);
    this._teardownCdpIfIdle();
  }

  async _stopRuntimeMonitor(sessionId) {
    if (!this._runtimeSubscribers.has(sessionId)) return;
    this._runtimeSubscribers.delete(sessionId);
    this._teardownCdpIfIdle();
  }

  close() {
    // 先置位：下面逐个 close webContents 的过程中如果有人 closeTab，
    // 不许再补新页（那会在拆窗口中间建 WebContents）。
    this._closed = true;
    // ER-010B §3A.8：先冻结 entry 创建，再枚举**全部** entry（现役 + 退休，含
    // _cdpEntriesByWc 弱表里的保留 entry —— 只扫 _cdpTabs 会漏掉它们）走唯一退休
    // 事务：监听器先摘、detach 只摘 own 且无 pending 的；带 pending 的 entry 退休
    // 保留，迟到结清只能清理它自己（T-ATT-30/61/62）。
    this._closing = true;
    for (const entry of Array.from(this._allCdpEntries)) {
      this._retireCdpEntry(entry.tabId, entry, 'closing');
    }
    this._networkSubscribers.clear();
    this._runtimeSubscribers.clear();
    this.networkMonitor.clear();
    // Reject any in-flight requests so callers don't hang on close.
    for (const [id, pending] of this._pendingRequests) {
      try { pending.reject(new Error('PageManager closing')); } catch (e) {}
    }
    this._pendingRequests.clear();
    // Same reasoning as closeTab: baselines belong to tabs that are about to
    // stop existing.
    this._snapshots.clear();
    this.downloadMonitor.close();
    if (this.mediaInline) this.mediaInline.clearAll();
    for (const [id, view] of this.tabs) {
      if (view.webContents && !view.webContents.isDestroyed()) {
        view.webContents.close();
      }
    }
    this.tabs.clear();
    ipcMain.removeAllListeners('ai:tree');
    ipcMain.removeAllListeners('ai:action_result');
    ipcMain.removeAllListeners('ai:event');
  }
}

export { PageManager };
