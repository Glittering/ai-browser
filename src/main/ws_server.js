// main/ws_server.js — WebSocket JSON-RPC server v2 (multi-tab)
import { WebSocketServer } from 'ws';
import { evaluateGuardError } from '../shared/guards.js';
import { withDeadline, actionDeadlineMs } from '../shared/deadline.js';
import { config } from '../shared/config.js';
// act 的参数形状归一（嵌套 params 与顶层平铺都接受）
import actParams from '../shared/act_params.cjs';
// 穿透影子根的 ref 查找。ui.scroll 的 target 也走它 —— 不穿透的话，目标在
// Web Component 里时会报 "target not found"，而元素其实就在那儿。
import findRefUtil from '../shared/find_ref.cjs';
// 错误日志：RPC 层异常必须落盘（此前只回一句 JSON-RPC error，现场永久丢失），
// 每次调用的摘要进环形缓冲，作为崩溃时的上下文。
import { recordError, recordDiag, noteCall, recentErrors, flightBegin, flightEnd } from './error_log.js';
// 默认目标标签页的判据（explicit > session > active > first），理由与两条不可
// 退让的约束见 shared/tab_route.cjs 顶部（多 agent 并用时"目标被别人改掉"）。
import tabRoute from '../shared/tab_route.cjs';
import tabGroup from '../shared/tab_group.cjs';
import profileUtil from '../shared/profile.cjs';
import runtimeIdentityUtil from '../shared/runtime_identity.cjs';

// Each startWSServer() owns a private WebSocketServer. Keeping it local (not a
// module global) means multiple servers can coexist — required by tests that
// spin up independent servers on ephemeral ports without one close() tearing
// down another's.
// Helper: search tree by field value
function findInTree(node, field, value) {
  if (!node) return null;
  if (node[field] && node[field].indexOf && node[field].indexOf(value) >= 0) return node;
  if (node.children) for (const c of node.children) { const f = findInTree(c, field, value); if (f) return f; }
  return null;
}
// wait{button_enabled} 的目标解析。
//
// 老实现直接 findInTree(tree,'label',target) —— 按 **label 子串** 匹配。可整个 API
// 里 target 一律指元素 id（get_tree 给的那个），agent 拿 id 来等就永远等不到：
// 实测传 'lateBtn'（元素 id）8s 超时后 satisfied=false，而传按钮文案 3ms 就满足
// （e2e/audit_ws.cjs AU-E1/AU-E2）。agent 会误判成"按钮一直禁用"。
//
// 现在先按 id 精确匹配，命中不了再退化成 label 子串（老用法仍然成立）。
// 顺序不能反：label 是子串匹配，'go' 会命中任何文案里带 go 的节点。
function findWaitTarget(tree, target) {
  if (!target) return null;
  const byId = findInTree(tree, 'id', String(target));
  if (byId && byId.id === String(target)) return byId;
  const any = findInTree(tree, 'id', String(target));
  if (any) return any;
  return findInTree(tree, 'label', String(target));
}

// 进程启动时刻（秒）。供 ui.server_info 报出去 —— pid 会被复用，只比 pid
// 不够稳；pid + started_at 两个一起才足以判定"是不是同一个进程"。
const serverStartedAt = Math.floor(Date.now() / 1000);

// 这些方法**不碰页面**，所以"你的标签页没了"不该拦它们 —— 否则 agent 在标签页
// 被别人关掉之后，连 ui.new_tab / ui.list_tabs 这种自救动作都会被错误挡回去，
// 等于把人锁在门外。
const TABLESS_METHODS = new Set([
  'ui.new_tab', 'ui.list_tabs', 'ui.close_tab', 'ui.server_info', 'ui.errors',
  'ui.window', 'ui.window_bounds', 'ui.window_shown', 'ui.quit',
  'ui.subscribe', 'ui.unsubscribe', 'ui.groups_debug', 'ui.panel_debug',
  'ui.profile_list', 'ui.profile_delete',
]);
// 这些方法本来就在"管理标签页"，不能先替调用方开一个工作页再执行。
const TAB_OWN_METHODS = new Set([
  'ui.new_tab', 'ui.list_tabs', 'ui.close_tab', 'ui.set_active_tab',
  'ui.server_info', 'ui.errors', 'ui.window', 'ui.window_bounds',
  'ui.window_shown', 'ui.quit', 'ui.subscribe', 'ui.unsubscribe', 'ui.hello',
  'ui.groups_debug', 'ui.panel_debug', 'ui.profile_list', 'ui.profile_delete',
]);

export function attachWorkspaceNote(payload, workspaceNote) {
  if (!workspaceNote || !payload || typeof payload !== 'object') return payload;
  if (payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)) {
    if (!payload.result.workspace) payload.result.workspace = workspaceNote;
  } else if (payload.error && typeof payload.error === 'object') {
    const data = payload.error.data;
    payload.error.data = data && typeof data === 'object' && !Array.isArray(data)
      ? { ...data, workspace: data.workspace || workspaceNote }
      : { workspace: workspaceNote };
  }
  return payload;
}

export function startWSServer(pageManager, port = config.wsPort, onQuit = null, opts = {}) {
  // Runtime identity is calculated from the code actually loaded by this process,
  // not from MCP's claim. It is returned during ui.hello before an Agent group is made.
  const runtimeIdentity = opts.runtimeIdentity || runtimeIdentityUtil.getRuntimeIdentity({
    userDataDir: config.userDataDir,
    pid: process.pid,
    startedAt: serverStartedAt,
  });
  // ⚠️ 页面 → 控制面：**握手带 Origin 一律拒**（2026-10-31 实测的攻击链）。
  //
  // 浏览器在 WebSocket 握手时必发 `Origin`，而 Node 客户端（`ws` 包、Node 全局
  // WebSocket —— CLI / MCP / e2e 都用这两种）**不发**（实测两者都是 null）。
  // 所以这条判据很硬：带 Origin = 浏览器来的 = 页面脚本在试图驱动浏览器。
  //
  // 为什么必须挡：只绑 loopback 挡不住页面（页面就在本机跑）。实测一个普通
  // http 页面 `new WebSocket('ws://127.0.0.1:9223')` 能连上，`ui.list_tabs`
  // 枚举出全部标签页，`ui.evaluate` 能读到**另一个源**的正文 —— 用户所有登录态
  // 都在射程内。
  //
  // 逃生门只给调试/对照实验：`AI_BROWSER_WS_ALLOW_ORIGIN=1` 或 options.allowOrigin。
  // 它的唯一正当用途是「证明拦截器真的在起作用」（阳性对照），生产环境不要开。
  const allowOrigin = opts.allowOrigin === true || process.env.AI_BROWSER_WS_ALLOW_ORIGIN === '1';
  // 拒绝日志要节流：恶意页面可以循环重连，把 error.jsonl 冲掉就等于毁掉现场。
  let rejected = 0;
  let rejectedWindowStart = Date.now();
  const noteRejected = (origin, ua) => {
    const now = Date.now();
    if (now - rejectedWindowStart > 60000) { rejected = 0; rejectedWindowStart = now; }
    rejected += 1;
    if (rejected <= 5) {
      recordError('ws_origin_rejected', {
        origin: String(origin).slice(0, 200),
        ua: String(ua || '').slice(0, 120),
        note: '握手带 Origin（浏览器/页面发起）—— 已拒绝。页面不允许驱动控制面。',
      });
    } else if (rejected === 6) {
      recordError('ws_origin_rejected', { note: '同一分钟内超过 5 次 Origin 拒绝，后续不再逐条落盘' });
    }
  };

  // Bind loopback only — the protocol carries no auth. ws' default (host
  // omitted) is 0.0.0.0, which would expose the browser — including all its
  // persisted logins — to the entire local network. Override via
  // AI_BROWSER_WS_HOST only with eyes open.
  const wss = new WebSocketServer({ port, host: config.wsBindHost });

  // Passing a host pushes Node onto the async DNS-lookup listen path, so
  // wss.address() is null until 'listening'. Cache it and let callers await.
  let bound = null;
  let listenError = null;
  const ready = new Promise((resolve, reject) => {
    wss.once('listening', () => { bound = wss.address(); resolve(bound); });
    wss.once('error', reject);
  });
  // ⚠️ 这里原来是 `.catch(() => {})` —— 监听失败被彻底吞掉。实测（2026-10-30，
  // 两个实例不同 userData、同端口）：第二个实例照常起了窗口，但没有 WS、没有
  // 一行报错、error.jsonl 里只有 boot。用户看到"窗口开着但什么都不响应"，
  // agent 连不上，两边都查不出原因 —— 静默失败比崩溃更难查。
  //
  // 现在：落盘（ws_listen_error）+ 打一行带可执行下一步的日志 + 记录错误对象，
  // 由 index.js 据此弹横幅。**不主动退出**：端口冲突可能是临时的（另一个实例
  // 正在关），窗口留着比直接消失更好，但状态必须如实说出来。
  ready.then(() => {
    console.log(`AI Browser WS server listening on ws://${bound.address}:${bound.port}`);
  }).catch((err) => {
    const e = err instanceof Error ? err : new Error(String(err));
    listenError = e;
    const code = (e && e.code) || 'unknown';
    recordError('ws_listen_error', {
      port,
      bind_host: config.wsBindHost,
      code,
      message: String(e.message || e).slice(0, 300),
      note: 'WS 未能监听：本实例收不到任何指令（窗口可能仍在，但没有入口）',
    });
    console.error(
      `[ws] 监听失败 ${config.wsBindHost}:${port} — ${code}: ${e.message}`
        + (code === 'EADDRINUSE'
          ? '（端口已被占用：先关掉另一个 ai-browser，或用 AI_BROWSER_PORT 换一个端口）'
          : '')
    );
  });

  wss.on('connection', (ws, req) => {
    // 页面 → 控制面：见 Origin 即拒（见上方注释；Node 客户端不带这个头）。
    const origin = req && req.headers ? req.headers.origin : undefined;
    if (origin && !allowOrigin) {
      noteRejected(origin, req && req.headers ? req.headers['user-agent'] : '');
      // 1008 = policy violation。先 close 再 return：不进 JSON-RPC 分发，
      // 连 ui.hello 都不允许（半认证状态比不认证更难查）。
      try { ws.close(1008, 'origin not allowed'); } catch (_e) {}
      return;
    }
    const sessionId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const subscriptions = new Set();
    // 连接的身份与工作区。isAgentConn 只有 ui.hello 才会置真 —— 裸 WS（e2e、
    // 脚本、调试）保持老行为：不传 tab 就打当前页。
    let clientName = null;
    // 组的归属键（agent 进程自报，重连不变）。没发 ui.hello 的连接为 null，
    // 各处退回 sessionId —— 等价于老行为。
    let groupKey = null;
    // 组的**身份**（agent 会话级：客户端名 + 工作目录）。进程换了但身份没换，
    // 就靠它把上一次的组（连同页）接回来。见 page_manager.ensureGroup。
    let groupScope = null;
    // 这条连接的默认身份（来自 hello 的 profile，通常是 MCP 侧的 AI_BROWSER_PROFILE）。
    // null = 没有默认，建页走公共池。注意它是**连接级默认**，不是"当前身份"：
    // 单次调用仍可用 params.profile 显式指定，两者互不覆盖。
    let connProfile = null;
    let isAgentConn = false;
    let helloAccepted = false;
    // A connection that declares itself via ui.hello must prove its runtime.
    // Bare WS clients that never hello remain available for legacy test/debug flows.
    let runtimeIdentityError = null;
    // 声明自己是 agent 的连接默认获得自动工作区；CLI 这类"人就坐在终端前"的
    // 入口显式关掉（auto_workspace:false），它想打当前页就是打当前页。
    let autoWorkspace = true;
    // 自报家门的两种写法都要认：MCP 发**通知**（无 id），有些客户端会发成
    // 普通请求（带 id 等回执）。只认通知的话，带 id 的那种会掉进 switch 变成
    // "Method not found"，而调用方通常只看结果不看错误 —— 表现就是"自动工作区
    // 有时生效有时不生效"，这类半生效最难查。
    const applyHello = (p) => {
      const params = p || {};
      if (!params.runtime_expectation || typeof params.runtime_expectation !== 'object') {
        runtimeIdentityError = 'runtime_identity_required';
        return {
          ok: false,
          error: runtimeIdentityError,
          runtime: runtimeIdentity,
        };
      }
      const mismatches = runtimeIdentityUtil.compareRuntimeIdentity(params.runtime_expectation, runtimeIdentity);
      if (mismatches.length) {
        runtimeIdentityError = 'runtime_mismatch';
        return {
          ok: false,
          error: runtimeIdentityError,
          mismatches,
          runtime: runtimeIdentity,
        };
      }
      // Validate and derive the entire candidate identity before mutating this
      // connection. A failed repeated hello must not half-switch its label/key/
      // scope while leaving the previous profile and accepted flag in place.
      const nextClientName = String(params.label || params.client || '').trim().slice(0, 24) || null;
      const nextGroupKey = String(params.key || '').trim().slice(0, 48) || sessionId;
      const nextGroupScope = String(params.scope || '').trim().slice(0, 80) || null;
      let nextAutoWorkspace = autoWorkspace;
      if (params.auto_workspace === false) nextAutoWorkspace = false;
      if (process.env.AI_BROWSER_AUTO_WORKSPACE === '0') nextAutoWorkspace = false;

      let prof = null;
      if (params.profile !== undefined && params.profile !== null) {
        try { prof = profileUtil.normalizeName(params.profile); }
        catch (e) {
          // A first hello that fails profile validation is not an accepted agent
          // identity. Older notification-style clients do not receive this result,
          // so keep the socket fail-closed until a later hello succeeds.
          if (!helloAccepted) runtimeIdentityError = 'invalid_profile';
          return { ok: false, error: 'invalid_profile', message: e.message };
        }
      }

      const nextConnProfile = connProfile === null ? prof : connProfile;
      if (connProfile !== null && prof && prof !== connProfile) {
        // A connection's profile is immutable. Rejected re-hello attempts leave
        // its existing label/key/scope/workspace identity unchanged.
        return { ok: false, error: 'profile_locked', profile: connProfile };
      }

      // Resolve/create the candidate group before committing connection state.
      // If group setup throws, the prior accepted identity remains intact.
      let g = null;
      if (typeof pageManager.ensureGroup === 'function') {
        try {
          g = pageManager.ensureGroup(nextGroupKey, nextClientName, {
            capped: params.capped !== false,
            sessionId,
            scope: nextGroupScope,
            profile: nextConnProfile,
          });
        } catch (e) {
          const error = String((e && e.code) || 'runtime_group_failed');
          if (!helloAccepted) runtimeIdentityError = error;
          return { ok: false, error, message: String((e && e.message) || e) };
        }
      }

      // Atomic commit: no connection identity field changes until validation
      // and group creation have both succeeded.
      clientName = nextClientName;
      groupKey = nextGroupKey;
      groupScope = nextGroupScope;
      autoWorkspace = nextAutoWorkspace;
      connProfile = nextConnProfile;
      isAgentConn = true;
      helloAccepted = true;
      runtimeIdentityError = null;
      return {
        ok: true,
        agent: clientName || true,
        auto_workspace: autoWorkspace,
        // 组 id 必须回：以前只回 label，agent 想程序化地认自己的组只能靠猜。
        ...(g ? { group_id: g.id, group: g.label } : {}),
        ...(connProfile ? { profile: connProfile } : {}),
        runtime: runtimeIdentity,
      };
    };

    pageManager.registerClient(sessionId, ws);

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }

      // Notification (no id)
      if (msg.id === undefined || msg.id === null) {
        if (msg.method === 'ui.subscribe') {
          const events = msg.params?.events || [];
          events.forEach(ev => subscriptions.add(ev));
          pageManager.addSubscription(sessionId, events);
        }
        if (msg.method === 'ui.unsubscribe') {
          const events = msg.params?.events || [];
          events.forEach(ev => subscriptions.delete(ev));
          pageManager.removeSubscription(sessionId, events);
        }
        // ui.hello：连接自报家门。MCP / CLI 在拿到 socket 后立刻发。
        //
        // 为什么需要它：WS 是纯 JSON-RPC，服务端只看到一个 socket，不知道对面
        // 是"一个 agent"还是"某段脚本"。而"要不要给你一块自己的工作区"必须
        // 区分这两种人 —— 脚本（e2e、调试）期望的是老行为：不传 tab 就打当前页。
        // 所以只有**主动声明自己是 agent**的连接才自动获得工作区。
        if (msg.method === 'ui.hello') {
          applyHello(msg.params);
        }
        return;
      }

      const { id, method, params = {} } = msg;
      // If a client attempted ui.hello but failed the runtime identity contract,
      // block every subsequent request before routing, workspace creation or page access.
      if (runtimeIdentityError) {
        ws.send(JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32002,
            message: runtimeIdentityError,
            data: { error: runtimeIdentityError },
          },
        }));
        return;
      }
      // 这次调用操作哪个标签页：调用方点名 > 本连接自己的标签页 > 人眼看的那一个。
      //
      // 以前这里是 `const tabId = params.tab`，缺省就落到全局 activeTab —— 单 agent
      // 时看不出问题，多个 agent 同时用时就是灾难：A 开一个标签页，所有人的默认
      // 目标都变成它；人切一下标签页，把所有 agent 的目标一起切走。判据集中在
      // shared/tab_route.cjs，这里只负责把会话维度接上去。
      //
      // 全程 try/catch + 能力探测：单测用的是 Mock PageManager（没有 tabs /
      // sessionTabOf），路由不该因此把每个方法都打成 500。
      let routed;
      try {
        if (typeof pageManager.resolveTargetTab === 'function') {
          routed = pageManager.resolveTargetTab({ explicit: params.tab, sessionId });
        } else {
          const known = (pageManager.tabs && typeof pageManager.tabs.keys === 'function')
            ? Array.from(pageManager.tabs.keys()) : [];
          routed = tabRoute.resolveTarget({
            explicit: params.tab,
            session: typeof pageManager.sessionTabOf === 'function' ? pageManager.sessionTabOf(sessionId) : null,
            active: pageManager.activeTab,
            tabs: known,
          });
          // 拿不到标签页清单（单测 mock）→ 不参与路由，按调用方给的来
          if (!known.length && (params.tab === undefined || params.tab === null)) {
            routed = { tab: null, source: 'unknown' };
          }
        }
      } catch (_) {
        routed = { tab: params.tab === undefined ? null : params.tab, source: 'unknown' };
      }
      let tabId = routed.tab;
      // 本次回复要附带的一次性提示（只在本连接刚拿到工作区时出现一次）。
      let workspaceNote = null;
      const send = (payload) => {
        attachWorkspaceNote(payload, workspaceNote);
        if (ws.readyState === 1) ws.send(JSON.stringify(payload));
      };
      // 会话标签页没了 → 必须在这一层拦住（否则会退回到别人的页面继续执行）。
      //
      // 但"点名了一个不存在的 tab"**不**在这里报：那是方法自己的校验，而且各方法
      // 的词汇更准（ui.repaint 报 no-such-tab、ui.diff 报 tab-mismatch，
      // 后者是语义检查而不是"找不到"）。在这里统一改写成 RPC error 会把
      // "跨 tab 比对被拒绝"这类可诊断的结论一并抹平。
      const routingError = () => {
        if (!routed.error || routed.source === 'gone') return false;
        send({ jsonrpc: '2.0', id, error: { code: -32001, message: routed.error, data: { source: routed.source } } });
        return true;
      };

      const t0 = Date.now();
      // 黑匣子：native 崩溃（段错误）不给 JS 任何收尾机会，只有这个"当前在忙什么"
      // 的小文件能留下指认证据。收尾在 finally 里，早退分支也覆盖到。
      const flight = flightBegin('rpc:' + method, {
        method,
        tab: params.tab,
        url: params.url,
        target: params.target,
        op: params.operation,
      });
      // ---- 自动工作区 ----------------------------------------------------
      //
      // agent 第一次要动页面、而它还没指定过任何目标时，给它一页**自己的**空标签，
      // 归到它自己的组里。这是"agent 的操作与人的操作完全隔离"的地基：默认目标
      // 再也不会落在人眼前那一页上（那是 v2.2.0 留下的最后一个口子 —— 会话没有
      // 绑定时就 fallback 到 active，而 active 永远是人正在看的页）。
      //
      // 四条不触发，缺一不可：
      //   1. 不是 agent（没发 ui.hello）：裸 WS（e2e / 脚本 / 调试）保持老行为，
      //      不传 tab 就打当前页 —— 否则所有回归和临时脚本都会突然对着一片空白。
      //   2. 方法本身在管标签页（new_tab / list_tabs / window …）：先开一页再列
      //      标签页是荒谬的。
      //   3. 调用方显式点了 tab，或本连接已经有绑定：那是明确意图，不许覆盖。
      //   4. AI_BROWSER_AUTO_WORKSPACE=0：留着给"我就想让它打当前页"的场景。
      if (isAgentConn && autoWorkspace && !TAB_OWN_METHODS.has(method) &&
          (params.tab === undefined || params.tab === null) &&
          typeof pageManager.newTab === 'function' &&
          typeof pageManager.sessionTabOf === 'function' &&
          pageManager.sessionTabOf(sessionId) === null) {
        try {
          const g = typeof pageManager.ensureGroup === 'function'
            ? pageManager.ensureGroup(groupKey || sessionId, clientName, { sessionId, scope: groupScope, profile: connProfile }) : null;
          // 第一页必须是连接默认身份 —— 否则 agent 的第一步用公共池（人的登录态），
          // 第二步起才换成自己的账号，前后不一致且没有任何提示。
          const wid = pageManager.newTab(null, {
            show: false,
            group: g ? g.id : undefined,
            ...(connProfile ? { profile: connProfile } : {}),
          });
          pageManager.bindSessionTab(sessionId, wid);
          tabId = wid;
          // 这条提示只出现一次（本连接第一次动手），所以可以写得具体些：
          // 它同时解释了"你拿到了一页空白"和"想看人的页面该怎么做"。
          workspaceNote = {
            tab: wid,
            group: g ? g.label : null,
            group_id: g ? g.id : null,
            profile: connProfile || 'public',
            created: true,
            hint: 'Your own blank tab. The user\'s visible page was left untouched and is NOT your target — navigate here. To just LOOK at the user\'s page: browse_tabs {op:"list"}, find the tab with group "human", pass its tab explicitly (reading does not take it over).',
          };
        } catch (e) {
          // 身份上限/非法名字必须当场说清楚：静默退回 public 会让 agent 以为
          // 自己在 acct-N，实际用的是人的登录态 —— 比直接失败危险得多。
          if (e && (e.code === 'profile_limit' || e.code === 'invalid_profile')) {
            send({ jsonrpc: '2.0', id, error: { code: -32602, message: String(e.code), data: { reason: String(e.code), message: String(e.message || e) } } });
            return;
          }
          // 其他原因建不出来就退回原目标：不能因为"想隔离"反而把这次调用打死。
        }
      }
      try {
        if (!TABLESS_METHODS.has(method) && routingError()) return;
        switch (method) {
          case 'ui.get_tree': {
            // P0 probe: params.ax routes to the AX read layer (getFullAXTree);
            // default path (preload extractor) is unchanged.
            //
            // `mode`（'diff'）只在 AX 读法里有意义。此前默认读法会**静默忽略**
            // 它，调用方拿到的还是整棵树却以为拿到了增量 —— 宁可报错说清楚。
            // 枚举必须先校验。`subset` 只认 'interactive'|'full'，此前传
            // 'all'（wrapper_hint 就一直这么建议）或任意拼错都会**静默返回全量**
            // ——调用方以为省了 token，实际一句没省，而且没有任何信号。这和
            // "参数根本不存在"是同一类失败，必须报错。
            const SUBSETS = ['interactive', 'full'];
            if (params.subset !== undefined && params.subset !== null && SUBSETS.indexOf(params.subset) < 0) {
              send({
                jsonrpc: '2.0', id,
                error: {
                  code: -32602,
                  message: `get_tree: unknown subset ${JSON.stringify(params.subset)} — use one of: ${SUBSETS.join(' / ')}`,
                },
              });
              break;
            }
            const MODES = ['diff', 'full'];
            if (params.mode !== undefined && params.mode !== null && MODES.indexOf(params.mode) < 0) {
              send({
                jsonrpc: '2.0', id,
                error: {
                  code: -32602,
                  message: `get_tree: unknown mode ${JSON.stringify(params.mode)} — use one of: ${MODES.join(' / ')}`,
                },
              });
              break;
            }
            if (params.mode && !params.ax) {
              send({
                jsonrpc: '2.0', id,
                error: {
                  code: -32602,
                  message: "get_tree: mode is only supported with ax:true (use {ax:true, mode:'diff'})",
                },
              });
              break;
            }
            const result = params.ax
              ? await pageManager.getTreeViaAx(tabId, {
                  subset: params.subset,
                  mode: params.mode,
                  focusedOnly: params.focusedOnly,
                })
              // subset 现在在默认读法上也生效（此前只有 ax 分支认它）
              : await pageManager.getTree(
                  // 两种拼写都认：raw WS 文档用 camelCase，MCP schema 用 snake_case。
                  // 只认一个的话，抄错的那一方会**静默**拿到整棵树（本项目最常见的坑）。
                  params.focusedOnly !== undefined ? params.focusedOnly : params.focused_only,
                  tabId,
                  { subset: params.subset },
                );
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.get_changes': {
            const result = await pageManager.getChanges(params.since, tabId);
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.fill': {
            // 语义级写操作：field(字段名) + value(文本) → 内部按 label 定位 →
            // 复用 act(setContent) 的受信输入 → get_value 回读 → 回执带 matched。
            // 不点保存：业务决策留给调用方。
            const result = await withDeadline(
              pageManager.fill(params.field, params.value, tabId),
              actionDeadlineMs('setContent', params), 'action:fill'
            );
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.act': {
            // RPC 边界上的保底：这一层也套 deadline，与 page_manager 内部那一层
            // 同源（都用 actionDeadlineMs 算预算）。为什么两层都要：
            //   - page_manager 那层保护所有内部调用方（capability_probe、直接 API）；
            //   - 这一层保护"以后新增的页面路径忘了套"，并且**可以用 mock PageManager
            //     做单测**（真实 PageManager 依赖 Electron，vitest 里起不来）。
            // 同源意味着两层不会打架：预算一致，谁先到期谁报，语义相同。
            //
            // 参数形状：`params:{...}` 是规范形状，顶层平铺的已知动作参数会被
            // 提升（见 shared/act_params.cjs）。此前平铺的 text/html 被静默丢掉，
            // 动作照常执行但输入为空 —— 调用方看到的是 "type called with empty text"。
            const hoisted = actParams.hoistActParams(params);
            const actParamsObj = hoisted.params;
            const budget = actionDeadlineMs(params.action, actParamsObj);
            try {
              const result = await withDeadline(
                pageManager.executeAction(params.action, params.target, actParamsObj, tabId),
                budget, `action:${params.action}`
              );
              // 提升过就在回执里说明：调用方会知道"我平铺的参数被接受了"，
              // 而不是下次换个客户端又悄悄失效。
              if (hoisted.hoisted.length && result && typeof result === 'object' && !result.params_hoisted) {
                result.params_hoisted = hoisted.hoisted;
              }
              // 这次点击开出了新标签页（target=_blank / window.open）→ 把这个连接的
              // 工作目标挪过去。注意只是**目标**：人眼前的页面由 page_manager 决定
              // （opener 可见时才会真的切过去），后台任务不会被这个跟随顶到前台。
              if (result && result.opened_tab && result.opened_tab.id) {
                pageManager.bindSessionTab(sessionId, result.opened_tab.id);
              }
              send({ jsonrpc: '2.0', id, result });
            } catch (e) {
              if (e && e.__deadline) {
                // 外层预算可能先于 page_manager 内层到期（内层还要等动作前探针）。
                // 所以这条兜底路径也要能识别"是对话框把页面冻住了"—— 否则用户
                // 看到的就是"点了删除，超时"，而屏幕上那个原生确认框没人应答。
                const dlg = await Promise.resolve()
                  .then(() => pageManager.recoverBlockedTab?.(tabId))
                  .catch(() => null);
                send({
                  jsonrpc: '2.0', id,
                  result: {
                    success: false,
                    error: dlg
                      ? `blocked by a browser-level JS dialog (${dlg.type}) — native sheet, not page DOM; the page is frozen while it is open. It has been ${dlg.accept ? 'accepted' : 'dismissed'} automatically; re-read the tree before retrying.`
                      : `${e.message} — the page's main thread is likely blocked; the action may have partially applied`,
                    timed_out: true,
                    deadline_ms: budget,
                    action: params.action,
                    ...(dlg ? { dialog: dlg, retry: 'verify_first' } : {}),
                  },
                });
              } else {
                throw e;
              }
            }
            break;
          }
          case 'ui.navigate': {
            // 导航不能换身份：webContents 的 session 在创建时就定了。以前多传的
            // 参数会被丢掉、页面照常跳转 —— agent 以为自己在 acct-1，其实在公共池。
            if (params.profile !== undefined && params.profile !== null) {
              send({
                jsonrpc: '2.0', id,
                result: {
                  ok: false,
                  error: 'profile_not_supported',
                  hint: 'profile is fixed at tab creation: use browse_tabs {op:"new", profile:"..."} and act on that tab.',
                },
              });
              break;
            }
            // navigate 现在返回 {ok, error?}：成功形状与旧的 {ok:true} 一致，
            // 失败时多一个原因。此前只有布尔，agent 拿到 ok:false 无从判断
            // 该重试还是换 URL；而"页面永不 did-finish-load"是会真实发生的。
            const r = await pageManager.navigate(params.url, tabId, { waitUntil: params.wait_until });
            send({ jsonrpc: '2.0', id, result: r && typeof r === 'object' ? r : { ok: !!r } });
            break;
          }
          case 'ui.repaint': {
            // Force the compositor to redraw a tab's view. Needed because
            // "the window shows a stale page" has NO observable state to detect:
            // the DOM tree / evaluate already report the NEW page while the
            // screen shows the OLD one. So the agent's only handle on it is an
            // explicit "this window looks wrong, redraw it".
            // hard:true 才做 1px 微调（会让页面重排两次，肉眼可见）。
            // 默认 soft：只 invalidate —— 高频调用不会把窗口刷成幻灯片。
            const r = pageManager.repaint(tabId, { hard: params && params.hard === true });
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          case 'ui.paint_check': {
            // "这一页到底画出来了没有"—— 只读，不改任何东西。
            //
            // 为什么必须有这个入口：白屏是唯一一种"did-finish-load 到了、
            // readyState=complete、evaluate 读得到文字、CDP 截图也有内容，
            // 但屏幕上就是纯白"的失败形态。所有既有观测口在这里集体失明，
            // 于是用户说"白的"、工具说"好的"，谁也拿不出证据。
            // 判定口径见 shared/blank_page.cjs。
            //
            // heal:true 时才走自救阶梯（repaint → reload → 给结论并上报），
            // 默认只观测 —— 调用方问"是不是白的"时，不该顺手把页面重载掉。
            // 走统一路由（tabId 已按 调用方点名 > 工作区 > 人眼在看 解析好）。
            // 此前这里是 `params.tab !== undefined ? params.tab : activeTab` ——
            // 直接读到"人正在看的那一页"，绕过了工作区归属。heal:true 时会去
            // 重载**别人的**标签页，而回执看起来一切正常。
            const r = params.heal ? await pageManager._auditPaint(tabId) : await pageManager.paintCheck(tabId);
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          case 'ui.window_bounds': {
            // 读：窗口 bounds / content bounds / 每个视图实际 bounds（一眼看出视图有没有
            // 跟上窗口）。写：setBounds + 立刻重排 + invalidate，然后回读实际结果。
            // 存在的理由：布局类缺陷（窗口缩放/全屏后内容缩成左上角一小块）此前无法
            // 复现也无法回归 —— 没有任何入口能改窗口尺寸。
            const r = pageManager.windowBounds(params && params.set ? params.set : null);
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          case 'ui.snapshot': {
            const r = await pageManager.snapshot({ js: params.js, label: params.label, frame_ref: params.frame_ref, tab: tabId });
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          case 'ui.diff': {
            const r = await pageManager.diff({
              snapshot: params.snapshot,
              js: params.js,
              rearm: params.rearm,
              forget: params.forget,
              frame_ref: params.frame_ref,
              tab: tabId,
            });
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          case 'ui.capabilities': {
            // "How should I operate THIS page?" — one call answers it: is the
            // graph DOM or canvas, is the body in an iframe, does the app hang a
            // model off window, which JSON endpoints exist, and therefore
            // whether to go structured-data / semantic-tree / pointer-gestures.
            const r = await pageManager.capabilities({
              tab: tabId,
              include_network: params.include_network,
              network_limit: params.network_limit,
              // deep：扫完 window 之后，再补一层「实例关在闭包里」的模型探测。
              deep: params.deep,
              max_items: params.max_items,
              frame_ref: params.frame_ref,
            });
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          case 'ui.app_model': {
            // capabilities 的补集：它扫 window，这里补「实例藏在闭包里」那一类。
            // 两次实测把 A 档站点判成「只能帧指纹」，原因就是少了这一步。
            const r = await pageManager.appModel({
              tab: tabId,
              include_items: params.include_items,
              max_items: params.max_items,
              frame_ref: params.frame_ref,
            });
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          case 'ui.evaluate': {
            // 参数名是 js；expr 是 MCP 层的叫法，作为别名保留 —— 文档里写错一次
            // （2026-10-20 技能里写成 expr）就会得到 `{value: undefined}`，
            // 看上去像"页面没东西"，实际是表达式根本没执行。别名 + 空表达式报错，
            // 把"静默返回 undefined"这条路彻底堵掉。
            const rawJs = params.js !== undefined ? params.js : params.expr;
            const js = String(rawJs === undefined || rawJs === null ? '' : rawJs);
            if (!js.trim()) {
              send({
                jsonrpc: '2.0', id,
                error: { code: -32602, message: 'empty expression: pass {"js":"<expression>"} (alias: "expr")' },
              });
              break;
            }
            // Guard rails (shared single source) — enforce length + reject
            // obvious Node-exfil patterns. The MCP layer applies the same guard;
            // a direct ws client bypasses MCP, so enforce the same contract here.
            const guardErr = evaluateGuardError(js);
            if (guardErr) {
              send({ jsonrpc: '2.0', id, error: { code: -32602, message: guardErr } });
              break;
            }
            // frame_ref: run inside that cross-process frame's context.
            // Needed because the implicit route (a literal data-ai-id="axf-..."
            // inside the JS) silently no-ops when the caller builds the selector
            // by string concatenation — the JS then runs in the top frame and
            // reads null back for an element that exists.
            const value = await pageManager.evaluate(js, tabId, { frameRef: params.frame_ref || undefined });
            send({ jsonrpc: '2.0', id, result: { value } });
            break;
          }
          // === Tab management ===
          case 'ui.new_tab': {
            // show 缺省 = **不显示**：人正在看的那一页是人的东西，agent 开一个新
            // 页面不该把它顶掉（多 agent 时更是如此：谁也说不清该顶掉谁）。
            // 例外见 shared/tab_route.cjs 的 shouldShowNewTab：显式 show:true、
            // 或者当前根本没有可见标签页（否则人打开窗口看到一片空白）。
            const show = tabRoute.shouldShowNewTab({
              requested: params.show === undefined ? undefined : params.show === true,
              hasVisible: !!pageManager.activeTab,
              // 人眼前还是启动页 = 还没有"人的页面"可保护，agent 的第一页直接顶上去
              visibleIsStartup: pageManager.activeTab !== null &&
                pageManager.activeTab === pageManager.startupTab,
            });
            // 无痕组：一份内存身份 + 一个独立的组。它不看连接默认身份（要的就是
            // "跟别的都不相通"），也不进注册表（关掉即清空）。
            if (params.private === true) {
              let privTab;
              try {
                privTab = pageManager.newPrivateTab(params.url || null);
              } catch (e) {
                send({
                  jsonrpc: '2.0', id,
                  error: {
                    code: -32602,
                    message: String((e && e.code) || 'new_tab_failed'),
                    data: { reason: String((e && e.code) || 'new_tab_failed'), private: true, message: String((e && e.message) || e) },
                  },
                });
                break;
              }
              const pg = typeof pageManager.groupMeta === 'function'
                ? pageManager.groupMeta(pageManager.groupOfTab(privTab)) : null;
              if (typeof pageManager.bindSessionTab === 'function') pageManager.bindSessionTab(sessionId, privTab);
              send({
                jsonrpc: '2.0', id,
                result: {
                  tab: privTab,
                  shown: false,
                  group: pg ? pg.label : null,
                  group_id: pg ? pg.id : null,
                  // 身份从 list_tabs 取（那里已经做过 session 反查）——
                  // 不必为了一个字段直接伸手进 view.webContents。
                  profile: ((pageManager.listTabs() || []).find((t) => t.id === privTab) || {}).profile || null,
                  private: true,
                },
              });
              break;
            }
            // 在**已有的组**里再开一页（无痕组浮层上的「+」是同一个能力）。
            // 身份从组上继承 —— 这一条与 params.profile 是互斥的：同时给等于
            // "在 a1 的组里开一页、但用 a2 的身份"，怎么解释都是错的，明确拒绝。
            if (params.group !== undefined && params.group !== null) {
              if (params.profile !== undefined && params.profile !== null) {
                send({
                  jsonrpc: '2.0', id,
                  error: {
                    code: -32602,
                    message: 'invalid_params',
                    data: {
                      reason: 'invalid_params',
                      message: 'group and profile are mutually exclusive: a tab group already owns an identity',
                    },
                  },
                });
                break;
              }
              let gTab;
              try {
                gTab = pageManager.newTabInGroup(String(params.group), params.url || null);
              } catch (e) {
                send({
                  jsonrpc: '2.0', id,
                  error: {
                    code: -32602,
                    message: String((e && e.code) || 'new_tab_failed'),
                    data: {
                      reason: String((e && e.code) || 'new_tab_failed'),
                      group: String(params.group),
                      message: String((e && e.message) || e),
                    },
                  },
                });
                break;
              }
              const gm = typeof pageManager.groupMeta === 'function'
                ? pageManager.groupMeta(String(params.group)) : null;
              if (typeof pageManager.bindSessionTab === 'function') pageManager.bindSessionTab(sessionId, gTab);
              send({
                jsonrpc: '2.0', id,
                result: {
                  tab: gTab,
                  shown: false,
                  group: gm ? gm.label : null,
                  group_id: gm ? gm.id : String(params.group),
                  profile: ((pageManager.listTabs() || []).find((t) => t.id === gTab) || {}).profile || 'public',
                },
              });
              break;
            }
            // 身份：显式 params.profile > 连接默认 > public。
            // 这里必须归一化并**明确报错**：非法名字静默退回 public 是最坏的失败形态
            // （agent 以为自己在 acct-1，实际在用人的登录态）。
            //
            // 顺序上必须**先定身份再定组**：组记着自己出生时的身份（收养要求一致），
            // 反过来的话"连接默认 a1、这一页显式 public"会生出一个标着 a1、页却在
            // 公共池的组，下次同 scope 收养时就对不上了。
            let profileName = connProfile;
            if (params.profile !== undefined && params.profile !== null) {
              try { profileName = profileUtil.normalizeName(params.profile); }
              catch (e) {
                send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid_profile', data: { reason: 'invalid_profile', message: String(e.message || e) } } });
                break;
              }
            }
            // 归属：这一页算谁的。agent 开的页进它自己的组（上限按组算），
            // 人点「+」开的页进 human 组（没有上限）。
            const g = typeof pageManager.ensureGroup === 'function'
              ? pageManager.ensureGroup(groupKey || sessionId, clientName, { sessionId, scope: groupScope, profile: profileName }) : null;
            const groupId = g ? g.id : undefined;
            // 上限：**拒绝**而不是偷偷挤掉一页。挤掉是破坏性的（agent 可能正
            // 在那一页上跑流程），而拒绝是一次必须做的决定 —— 这正是上限存在
            // 的目的：逼 agent 把没用的页关掉，而不是无限开。
            //
            // 只对**声明过自己是 agent** 的连接生效：裸 WS（e2e / 脚本 / 调试）
            // 不受限，否则那些一次性开二十个标签的回归套件会突然开始报 group-full。
            const cap = (isAgentConn && g && typeof pageManager.canOpenInGroup === 'function')
              ? pageManager.canOpenInGroup(groupId) : { allowed: true };
            if (!cap.allowed) {
              const open = typeof pageManager.tabsInGroup === 'function'
                ? pageManager.tabsInGroup(groupId) : [];
              send({
                jsonrpc: '2.0', id,
                error: {
                  code: -32001,
                  message: `your tab group is full (${cap.count}/${cap.limit}) — close one before opening another`,
                  data: {
                    reason: 'group-full',
                    group: g.label, limit: cap.limit, count: cap.count,
                    // draft / downloading 必须标出来：agent 接下来要**自己决定关哪一页**，
                    // 而"关掉这一页会丢半封信 / 会取消正在下的文件"只有主进程知道。
                    tabs: open.map((t) => ({
                      tab: t.id, url: t.url,
                      ...(t.draft ? { draft: true } : {}),
                      ...(t.downloading ? { downloading: true } : {}),
                    })),
                    hint: 'browse_tabs {op:"close", tab:<id>} on one you no longer need'
                      + ' — prefer a tab without draft/downloading',
                  },
                },
              });
              break;
            }
            let newTabId;
            try {
              newTabId = pageManager.newTab(params.url || null, {
                show,
                group: groupId,
                ...(profileName ? { profile: profileName } : {}),
              });
            } catch (e) {
              // profile_limit / invalid_profile 等：回执里带 reason，agent 才能自己决定
              // 是删一个池还是换名字，而不是把 "new tab failed" 当成页面问题重试。
              send({
                jsonrpc: '2.0', id,
                error: {
                  code: -32602,
                  message: String((e && e.code) || 'new_tab_failed'),
                  data: {
                    reason: String((e && e.code) || 'new_tab_failed'),
                    profile: profileName || 'public',
                    message: String((e && e.message) || e),
                  },
                },
              });
              break;
            }
            // 新标签页立刻成为**这个连接的**工作目标（不影响别的连接、也不影响人）。
            if (typeof pageManager.bindSessionTab === 'function') pageManager.bindSessionTab(sessionId, newTabId);
            send({
              jsonrpc: '2.0', id,
              result: {
                tab: newTabId,
                shown: show,
                group: g ? g.label : null,
                group_id: g ? g.id : null,
                profile: profileName || 'public',
              },
            });
            break;
          }
          case 'ui.close_tab': {
            const target = params.tab !== undefined && params.tab !== null ? params.tab : tabId;
            const ok = pageManager.closeTab(target);
            // **只有自己关掉自己那个页**才解绑：那是一次明确的"我不用它了"，
            // 之后的调用照浏览器惯例落到当前可见页。
            // 别人的页被关掉时绑定要留着 —— 下一次调用必须明确报"你的页没了"，
            // 否则 agent 会在**另一个 agent 的页面**上继续执行，回执还是 success。
            if (ok && typeof pageManager.sessionTabOf === 'function' &&
                pageManager.sessionTabOf(sessionId) === target) {
              pageManager.bindSessionTab(sessionId, null);
            }
            send({ jsonrpc: '2.0', id, result: { ok, tab: target } });
            break;
          }
          case 'ui.list_tabs': {
            const tabs = pageManager.listTabs();
            // mine：只在自己那一条上出现（不加的人拿不到这个字段，省 token）。
            // 多 agent 时"我在哪个标签页上"必须能问出来，否则 agent 只能靠猜。
            const mine = typeof pageManager.sessionTabOf === 'function' ? pageManager.sessionTabOf(sessionId) : null;
            if (mine !== null && mine !== undefined) {
              for (const t of tabs) if (t.id === mine) t.mine = true;
            }
            // groups：每组的页数与上限。agent 要能**事先**知道自己还有几个名额，
            // 而不是撞到 group-full 才知道 —— 那时代码已经写到一半了。
            const groups = typeof pageManager.listGroups === 'function' ? pageManager.listGroups() : [];
            // evicted：被上限挤掉（只可能是页面自己弹窗撑爆的时候）的页，
            // 回采一次就清空 —— 不说的话 agent 会以为那一页"自己消失了"。
            const evicted = Array.isArray(pageManager.evictions) ? pageManager.evictions.splice(0) : [];
            send({
              jsonrpc: '2.0', id,
              result: {
                tabs,
                ...(groups.length ? {
                  groups: groups.map((g) => ({
                    id: g.id, label: g.label, count: g.count,
                    // limit 只对受约束的组有意义；不限量的组别报一个假的 8
                    limit: g.capped === true ? g.limit : null,
                    // mine：哪一组是**这条连接**的。不能拿 agent:<sessionId> 去比 ——
                    // 组可能是从上一个进程那儿收养来的，id 不是本连接的 sessionId。
                    ...(g.id === (typeof pageManager.groupOfSession === 'function'
                      ? pageManager.groupOfSession(sessionId)
                      : tabGroup.groupIdForSession(sessionId)) ? { mine: true } : {}),
                  })),
                } : {}),
                ...(evicted.length ? { evicted } : {}),
              },
            });
            break;
          }
          // 窗口首次显示的时刻与当时页面状态。
          // 存在的理由：白屏类缺陷的根因是"窗口显示了但渲染器还没画出第一帧"，
          // 而这只能从窗口侧观测 —— WS 端口在 createWindow 中途就开了，比
          // showInitialWindow 早，从 agent 侧轮询永远测不到那个时序。
          // 一次性记录：窗口只首次显示一次，之后一直是它。
          case 'ui.window_shown': {
            send({ jsonrpc: '2.0', id, result: { shown: pageManager.windowShownAt || null } });
            break;
          }
          case 'ui.set_active_tab': {
            // 语义：把这个会话的工作目标换成 params.tab，并（默认）把它显示出来。
            // show:false = "我只想换目标，别动人眼前的页面"。
            //
            // tab 不存在时回 `{ok:false, error:'no-such-tab'}`（**不是** JSON-RPC error）：
            // 这是"这一次切换没成功"，不是"这次调用本身不合法"，调用方要能用同一个
            // 回执通道区分它和"路由崩了"。契约由 test_ws_handlers 的 TAB-2 钉住。
            const target = params.tab;
            const exists = target !== undefined && target !== null &&
              pageManager.tabs && typeof pageManager.tabs.has === 'function' && pageManager.tabs.has(target);
            // 回执形状是 2026-10-19 那次事故的回归点（agent 曾收到 `{}`）：
            // 成功就回 `{ok:true}`，多余字段一个都不加 —— 只有调用方显式要
            // `show:false`（新语义）时才多一个 `shown`。
            if (!exists && pageManager.tabs && typeof pageManager.tabs.has === 'function') {
              send({ jsonrpc: '2.0', id, result: { ok: false, error: 'no-such-tab', tab: target } });
              break;
            }
            if (!exists) {
              // 没有 tabs 能力的调用方（单测 mock）：按老契约让 setActive 自己回
              const okMock = typeof pageManager.setActive === 'function' ? pageManager.setActive(target) : false;
              send({ jsonrpc: '2.0', id, result: okMock
                ? (params.show === false ? { ok: true, shown: false } : { ok: true })
                : { ok: false, error: 'no-such-tab' } });
              break;
            }
            if (typeof pageManager.bindSessionTab === 'function') pageManager.bindSessionTab(sessionId, target);
            const ok = params.show === false ? true : pageManager.setActive(target);
            send({ jsonrpc: '2.0', id, result: ok
              ? (params.show === false ? { ok: true, shown: false } : { ok: true })
              : { ok: false, error: 'no-such-tab', tab: target } });
            break;
          }
          // 窗口可见性 / 最小化。后台运行（无头式无人值守）的唯一开关，
          // 详见 page_manager.windowState 的注释。
          case 'ui.window': {
            if (typeof pageManager.windowState !== 'function') {
              send({ jsonrpc: '2.0', id, result: { ok: false, error: 'window control not available (no Electron window)' } });
              break;
            }
            let r;
            if (params.visible !== undefined) r = pageManager.setWindowVisible(params.visible === true, { focus: params.focus === true });
            else if (params.minimized !== undefined) r = await pageManager.setWindowMinimized(params.minimized === true);
            else r = pageManager.windowState();
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          // 服务端的进程身份。存在的理由（2026-10-15 实测）：调用方**无法确认
          // 自己连上的是不是自己拉起的那个实例**。决定性实验——在"端口忙"预检
          // 之后让一个冒牌 WS server 抢占端口，e2e 套件照常发出 ui.new_tab /
          // ui.evaluate / ui.get_tree 却毫不知情：测的是别人的实例，结果毫无
          // 意义，而且不报错，只给出一堆莫名其妙的失败。
          // 有了 pid，调用方就能核对"是不是我 spawn 的那个进程"。
          // 自报家门的"请求"写法（带 id）：报完立刻回执，调用方好确认身份已生效。
          case 'ui.hello': {
            send({ jsonrpc: '2.0', id, result: applyHello(params) });
            break;
          }
          // === 身份池（只读/清理；不进 MCP 工具表，省 schema 预算）===
          case 'ui.profile_list': {
            const pool = pageManager._pool;
            if (!pool) {
              send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'profile pool not available' } });
              break;
            }
            const tabs = pageManager.listTabs();
            const rows = await Promise.all(pool.list().map(async (row) => {
              let cookies = null;
              try {
                if (row.session && row.session.cookies && typeof row.session.cookies.get === 'function') {
                  cookies = (await row.session.cookies.get({})).length;
                }
              } catch (_) { cookies = null; }
              const count = row.profile === profileUtil.PUBLIC
                ? tabs.filter((t) => !t.profile).length
                : tabs.filter((t) => t.profile === row.profile).length;
              return {
                profile: row.profile,
                partition: row.partition,
                created_at: row.created_at,
                tabs: count,
                cookies,
                // 临时池（无痕组）：调用方看到它就知道"关掉就没了，别指望重启还在"
                ...(row.ephemeral ? { ephemeral: true } : {}),
              };
            }));
            send({ jsonrpc: '2.0', id, result: { profiles: rows, limit: pool.limit() } });
            break;
          }
          case 'ui.profile_delete': {
            const pool = pageManager._pool;
            if (!pool) {
              send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'profile pool not available' } });
              break;
            }
            let name;
            try { name = profileUtil.normalizeName(params.profile); }
            catch (e) {
              send({ jsonrpc: '2.0', id, result: { ok: false, error: 'invalid_profile', message: String(e.message || e) } });
              break;
            }
            // 有页就不删：关页可能是丢草稿/取消下载，必须由调用方决定关哪一页。
            const used = pageManager.listTabs().filter(
              (t) => (name === profileUtil.PUBLIC ? !t.profile : t.profile === name)
            );
            if (used.length) {
              send({
                jsonrpc: '2.0', id,
                result: {
                  ok: false,
                  error: 'profile_in_use',
                  profile: name,
                  tabs: used.map((t) => ({ tab: t.id, url: t.url, title: t.title })),
                },
              });
              break;
            }
            try {
              const cleared = await pool.remove(name);
              // 轨迹：删池是破坏性的，事后必须能查到"什么时候删的"。
              try {
                recordDiag('profile_deleted', {
                  profile: name,
                  partition_tail: String(pool.partitionOf(name)).slice(-8),
                  cookies_cleared: cleared && cleared.cookies,
                });
              } catch (_) { /* 同上 */ }
              send({ jsonrpc: '2.0', id, result: { ok: true, profile: name, cleared } });
            } catch (e) {
              send({
                jsonrpc: '2.0', id,
                result: { ok: false, error: String((e && e.code) || 'profile_delete_failed'), message: String((e && e.message) || e) },
              });
            }
            break;
          }
          case 'ui.server_info': {
            send({
              jsonrpc: '2.0', id,
              result: {
                pid: process.pid,
                // 进程启动时刻（秒）。pid 可被复用，两个数字一起才够稳。
                started_at: serverStartedAt,
                runtime: runtimeIdentity,
                ws_port: port,
                platform: process.platform,
                // 身份：UA / UA-CH 品牌 / 平台，以及哪些 tab 真的下发了元数据。
                // 排查"风控说我们 UA 和 hints 不一致"时，这是第一手证据。
                ...(pageManager.identityInfo ? { identity: pageManager.identityInfo() } : {}),
                // 渲染路径：{gpu:true|false, reason:'default'|'env'|'fallback'}。
                // 白屏/缩放类缺陷的复现与"这条路有没有关系"都要靠它。
                ...(pageManager.renderPath ? { render_path: pageManager.renderPath } : {}),
                // 窗口状态：后台运行时要能问到"现在到底是不是隐藏的"，否则
                // "我没看到窗口却以为它在显示"这类问题只能靠猜。
                ...(pageManager.windowState ? { window: pageManager.windowState() } : {}),
                // 应用图标：source 表明这次 Dock 图标来自 bundle 的 icns 还是运行时
                // dock.setIcon（源码启动）。content_ratio 是实际设进去那张图的内容
                // 占比 —— macOS 的图标网格约 0.867；两条路径不一致就会"一会大一会
                // 小"，所以这里要能直接判定，而不是靠肉眼比。
                ...(pageManager.appIcon ? { icon: pageManager.appIcon } : {}),
                // 这个连接的工作标签页（多 agent 时用来核对自己绑到了哪一页）
                ...(pageManager.sessionTabOf ? { session_tab: pageManager.sessionTabOf(sessionId) } : {}),
              },
            });
            break;
          }
          // === 只读诊断：这一页的导航历史长什么样 ===
          //
          // 存在的理由：错误页、失败导航会不会在历史栈里留垃圾条目，**只能在主进程
          // 看** —— 页面侧只读得到 history.length 一个数字，读不到每个条目是什么。
          // 没有这条通道，"点返回没反应"就只能靠猜（2026-11-29 修阿里活动页那次，
          // 正是卡在这里）。
          //
          // 只读，不改任何状态：不动 index、不导航，问完就走。
          case 'ui.history': {
            const wantTab = (params.tab === undefined || params.tab === null) ? tabId : params.tab;
            const view = typeof pageManager._getView === 'function' ? pageManager._getView(wantTab) : null;
            const wc = view && view.webContents;
            if (!wc || wc.isDestroyed()) {
              send({ jsonrpc: '2.0', id, error: { code: -32004, message: 'no such tab', data: { tab: wantTab } } });
              break;
            }
            const nh = wc.navigationHistory;
            const entries = nh && typeof nh.getAllEntries === 'function' ? nh.getAllEntries() : [];
            send({
              jsonrpc: '2.0', id,
              result: {
                tab: wantTab,
                current: wc.getURL(),
                index: nh && typeof nh.getActiveIndex === 'function' ? nh.getActiveIndex() : null,
                can_back: nh ? nh.canGoBack() : null,
                can_forward: nh ? nh.canGoForward() : null,
                entries: entries.map((e) => ({ url: e.url || '', title: e.title || '' })),
              },
            });
            break;
          }

          // ui.groups_debug —— 只读诊断：每个组的内部状态（scope / 有谁在用 / 多久没动）。
          //
          // 为什么要有它（2026-11-29）：排查"一个 agent 开了好几个组"时，光看
          // list_tabs 的回执只能看到 id 和页数，看不出"这个组为什么没被收养"。
          // 这几项正好决定收养能不能发生：scope 对不对得上、sessions 是不是空的、
          // 闲置有没有超过保护期。和 ui.history 一样，是给排查用的，别在流程里依赖。
          case 'ui.groups_debug': {
            const rows = [];
            for (const [gid, g] of pageManager._groups) {
              rows.push({
                id: gid,
                label: g.label,
                scope: g.scope || null,
                seq: g.seq,
                color: g.color,
                capped: !!g.capped,
                sessions: g.sessions instanceof Set ? g.sessions.size : null,
                idle_ms: g.idleSince ? Date.now() - g.idleSince : null,
                tabs: pageManager.tabsInGroup(gid).length,
                created_at: g.createdAt,
                last_used_at: g.lastUsedAt || null,
              });
            }
            send({
              jsonrpc: '2.0', id,
              result: {
                groups: rows,
                key_to_group: Object.fromEntries(pageManager._keyToGroup || []),
                idents: Object.fromEntries(
                  [...(pageManager._groupIdent || [])].map(([k, v]) => [k, { seq: v.seq, label: v.label, gid: v.gid, at: v.at }]),
                ),
              },
            });
            break;
          }
          // 标签组浮层的调试口（人看的那块 UI，不进 MCP 工具表）。
          // 存在的理由只有一个：浮层挂在悬停上，e2e / 排查没法"把鼠标移过去"，
          // 没有这个口就只能靠人手点，等于永远没有自动化验证。
          case 'ui.panel_debug': {
            const hooks = pageManager._panelHooks;
            if (!hooks) {
              send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'panel not available' } });
              break;
            }
            const action = String(params.action || 'state');
            if (action === 'open') {
              const opened = hooks.open({
                group: params.group,
                mode: params.mode === 'grid' ? 'grid' : 'list',
                anchorLeft: Number(params.anchor_left) || 8,
              });
              send({ jsonrpc: '2.0', id, result: { ok: true, opened: !!opened, state: hooks.state() } });
            } else if (action === 'rects') {
              Promise.resolve(hooks.rects ? hooks.rects() : { ok: false, error: 'no rects hook' })
                .then((r) => send({ jsonrpc: '2.0', id, result: { ok: true, ...r } }))
                .catch((e) => send({ jsonrpc: '2.0', id, result: { ok: false, error: String((e && e.message) || e) } }));
              break;
            } else if (action === 'check') {
              // 自检：面板真实渲染的几何 + 缩略图统计 + problems（见 group_panel.check）。
              Promise.resolve(hooks.check ? hooks.check() : { ok: false, error: 'no check hook' })
                .then((r) => send({ jsonrpc: '2.0', id, result: r || { ok: false } }))
                .catch((e) => send({ jsonrpc: '2.0', id, result: { ok: false, error: String((e && e.message) || e) } }));
              break;
            } else if (action === 'eval') {
              // 只读探针（见 group_panel.inspect）：用来区分"没抓到图"和"推了但界面没变"。
              Promise.resolve(hooks.eval ? hooks.eval(String(params.js || '')) : { ok: false, error: 'no eval hook' })
                .then((r) => send({ jsonrpc: '2.0', id, result: r || { ok: false } }))
                .catch((e) => send({ jsonrpc: '2.0', id, result: { ok: false, error: String((e && e.message) || e) } }));
              break;
            } else if (action === 'thumb') {
              // 缩略图单发：宫格里的图是异步补的，抓不到时只有"占位符"这一个
              // 外部现象，分不清是"这一页没画过"还是"这条路坏了"。这个口
              // 把每一发的真实结果（字节数 / 空）暴露出来。
              pageManager.thumb(Number(params.tab), { width: Number(params.width) || 460, timeoutMs: 2000 })
                .then((url) => send({ jsonrpc: '2.0', id, result: { ok: !!url, bytes: url ? url.length : 0 } }))
                .catch((e) => send({ jsonrpc: '2.0', id, result: { ok: false, error: String(e && e.message || e) } }));
              break;
            } else if (action === 'close') {
              hooks.hide();
              send({ jsonrpc: '2.0', id, result: { ok: true, state: hooks.state() } });
            } else {
              send({ jsonrpc: '2.0', id, result: { ok: true, state: hooks.state() } });
            }
            break;
          }
          // === Subscribe/unsubscribe (with response) ===
          case 'ui.subscribe': {
            const events = params.events || [];
            events.forEach(ev => subscriptions.add(ev));
            pageManager.addSubscription(sessionId, events);
            send({ jsonrpc: '2.0', id, result: { ok: true } });
            break;
          }
          case 'ui.unsubscribe': {
            const events = params.events || [];
            events.forEach(ev => subscriptions.delete(ev));
            pageManager.removeSubscription(sessionId, events);
            send({ jsonrpc: '2.0', id, result: { ok: true } });
            break;
          }
          // === ui.canvas_* — canvas 绘制调用记录（语义层，非像素） ===
          case 'ui.canvas_configure': {
            // canvasConfigure 是 async（可能触发 hook 安装与按要求的重载），必须 await
            const result = await pageManager.canvasConfigure(tabId, {
              mode: params.mode,
              clear: params.clear === true,
              reload: params.reload === true,
            });
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.canvas_list': {
            const result = pageManager.canvasList(tabId);
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.canvas_read': {
            const result = pageManager.canvasRead(tabId, {
              canvasId: params.canvas_id,
              view: params.view,
              sinceSeq: params.since_seq,
              limit: params.limit,
            });
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.canvas_capture': {
            // 视觉兜底：默认不该被调用。只在语义层读不懂（WebGL / 纯像素 canvas）
            // 时由调用方显式触发；会消耗调用方的视觉 token。
            const result = await pageManager.canvasCapture(tabId, params.canvas_id);
            send({ jsonrpc: '2.0', id, result: result || { error: 'canvas not found or capture failed' } });
            break;
          }
          case 'ui.get_focused': {
            const result = await pageManager.getFocused(tabId);
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.auth_state': {
            // 登录态 / 登录墙自查。长任务里每个关键步骤前问一次，成本近似为零。
            // auth_wall.detected=true 是硬事实（URL 命中登录域 / 页面上有密码框），
            // 此时任何"操作没生效"的排查都该先停下 —— 你大概不在目标站点的工作页。
            const result = await pageManager.authState(tabId);
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.screenshot': {
            // 视口截图（P0-1）。工具面此前只有元素树一只眼睛，树里没有的
            // （浮层/canvas/遮挡/渲染错位）就完全不可见 —— 而它们正是操作
            // 失败的主因。失败时"先看截图"从此有工具可依。
            // 参数：{ tab, format: 'png'|'jpeg'|'webp', quality: 0-100,
            //         fullPage: bool, clip: {x,y,width,height,scale}, path,
            //         source: 'auto'|'surface'|'cdp' }
            // 取帧两档（surface 优先，见 screenshot_opts.cjs）：回执里的 source
            // 说明这一张图是哪一档来的 —— 主线程被占死的页面也能有图，就靠这个。
            const result = await pageManager.screenshot(tabId, params);
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.peek': {
            // A (plan §9.5): safely reveal a folded/hoverable affordance and
            // return the AX diff. Non-committing (hover only).
            const result = await pageManager.peek(tabId, params.target, params);
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          // === ui.wait — poll until condition or timeout ===
          case 'ui.wait': {
            // params: { condition, target, text, timeout_ms }
            //
            // ⚠️ condition 必须**先校验**：此前写错一个条件（比如 'text-contains'）
            // 不会报错，只会每 500ms 抽一次整棵树、抽到 120s 上限，然后回
            // `satisfied:false` —— 调用方以为"条件没出现"，实际上是参数写错了。
            const WAIT_CONDITIONS = ['button_enabled', 'modal_appeared', 'text_contains', 'url_contains'];
            if (!WAIT_CONDITIONS.includes(params.condition)) {
              send({
                jsonrpc: '2.0', id,
                error: {
                  code: -32602,
                  message: `unknown wait condition ${JSON.stringify(params.condition)} — use one of: ${WAIT_CONDITIONS.join(' / ')}`,
                },
              });
              break;
            }
            // 必填参数也要先校验：`button_enabled` 不传 target、`text_*` 不传 text
            // 时，旧代码会在轮询里拿一个恒不成立的条件跑满 timeout，最后回
            // `satisfied:false`。调用方读到的是"条件没出现"，而真相是"你少传了一个
            // 参数"——这两种情况要付出的代价完全不同（一个该重试，一个该改代码）。
            const NEEDS = {
              button_enabled: 'target',
              text_contains: 'text',
              url_contains: 'text',
            };
            const needKey = NEEDS[params.condition];
            if (needKey) {
              const v = params[needKey];
              const missing = v === undefined || v === null || (typeof v === 'string' && v === '');
              if (missing) {
                send({
                  jsonrpc: '2.0', id,
                  error: {
                    code: -32602,
                    message: `wait: condition '${params.condition}' requires ${needKey} (got ${JSON.stringify(v)})`,
                  },
                });
                break;
              }
            }
            // timeout_ms 必须钳制：调用方写 600000 会让这条 RPC 和一次 500ms 一轮的
            // 树抽取循环一直跑着，而 agent 那边通常早就超时放弃了。
            const timeoutMs = Math.max(100, Math.min(120000, Number(params.timeout_ms) || 10000));
            const pollMs = 500;
            const startTime = Date.now();
            let satisfied = false;
            let attempts = 0;
            // 最后一次"这一轮没读成"的原因。仅仅不满足**不是**错误，但读失败
            // 必须如实报出来 —— 否则调用方分不清"条件没出现"和"我一直在读空"。
            let lastError = null;
            // ER-008：modal_appeared 是 **DOM-only** 的等待条件，且读失败不许被
            // 当成阴性观察。成功观察（DOM 上下文来源 complete）与读失败分开
            // 计数：一次 complete 观察里看到弹窗 → satisfied:true；从未有过
            // complete 观察 → satisfied:null + observation_status:'unavailable'，
            // last_error 是封闭理由码（绝不回异常原文）；有过 complete 观察但没
            // 见到弹窗 → satisfied:false + observation_status:'complete'。
            let completeObservations = 0;
            let readErrors = 0;
            const isModalWait = params.condition === 'modal_appeared';
            // 只有两种情况需要建树。text/url 用一条 evaluate 就能答，
            // 此前每一轮都先抽整棵树再丢弃 —— 在真实站点上一轮几十毫秒到几百毫秒，
            // 等于把 wait 的响应时间拖成读树的时间（且 5 次/秒）。
            const needsTree = params.condition === 'button_enabled' || params.condition === 'modal_appeared';

            const poll = async () => {
              while (Date.now() - startTime < timeoutMs) {
                attempts++;
                // ⚠️ 单次抽取失败不是"等待失败"。导航之后的几百毫秒里文档正在换，
                // preload 的 ai:extract 会因为旧文档已拆而超时（getTree 硬 5s 后
                // reject）。此前这里没有 try/catch → `browse_wait({url_contains})`
                // 这个最典型的用法直接变成 -32603 internal error，而调用方看到
                // "内部错误"的合理反应是**重试导航**，把已经成功的导航重做一遍。
                let tree = null;
                let ctx = null;
                let pollErr = null;
                if (needsTree) {
                  try {
                    const result = await pageManager.getTree(false, tabId);
                    tree = result?.tree;
                    ctx = result?.context;
                  } catch (e) {
                    pollErr = e;
                    if (!isModalWait) lastError = String((e && e.message) || e);
                  }
                }

                if (params.condition === 'button_enabled' && params.target) {
                  // Find button by id first (what get_tree hands the agent), label as fallback
                  const btn = findWaitTarget(tree, params.target);
                  if (btn && (!btn.states || btn.states.indexOf('disabled') < 0)) {
                    satisfied = true; break;
                  }
                }
                if (isModalWait) {
                  // 有效观察只认 DOM 来源 complete（兼容期认旧 read_ok===true 投影）。
                  // AX 证据不进来 —— modal_appeared 的语义是"DOM 弹窗候选存在"。
                  const src = ctx && ctx.sources && ctx.sources.dom_context;
                  const complete = src
                    ? src.status === 'complete'
                    : !!(ctx && ctx.read_ok === true);
                  if (complete) {
                    completeObservations++;
                    if (ctx.modals && ctx.modals.length > 0) { satisfied = true; break; }
                  } else {
                    // 桥声明失败 / IPC 错误 / 超时都不是"没出现" —— 计入读失败，
                    // 沿用既有轮询策略让瞬时导航抖动可恢复。
                    readErrors++;
                    lastError = (src && src.reason_code)
                      || (pollErr && pollErr.reason_code)
                      || 'ipc_error';
                  }
                }
                if (params.condition === 'text_contains' && params.text) {
                  try {
                    const bodyText = await pageManager.evaluate('document.body.innerText', tabId);
                    if (bodyText && bodyText.indexOf(params.text) >= 0) { satisfied = true; break; }
                  } catch (e) {
                    lastError = String((e && e.message) || e);
                  }
                }
                if (params.condition === 'url_contains' && params.text) {
                  try {
                    const url = await pageManager.evaluate('location.href', tabId);
                    if (url && url.indexOf(params.text) >= 0) { satisfied = true; break; }
                  } catch (e) {
                    lastError = String((e && e.message) || e);
                  }
                }

                await new Promise(r => setTimeout(r, pollMs));
              }
            };

            await poll();
            if (isModalWait) {
              const unavailable = completeObservations === 0;
              send({
                jsonrpc: '2.0', id,
                result: {
                  satisfied: unavailable ? null : satisfied,
                  observation_status: unavailable ? 'unavailable' : 'complete',
                  elapsed_ms: Date.now() - startTime,
                  attempts,
                  read_errors: readErrors,
                  ...(lastError && (unavailable || readErrors > 0) ? { last_error: lastError } : {}),
                },
              });
              break;
            }
            send({
              jsonrpc: '2.0', id,
              result: {
                satisfied,
                elapsed_ms: Date.now() - startTime,
                // 抽了几轮。0 轮 = 一次都没轮到（超时被钳到极小或页面立即失效），
                // 这个数字让"等了两秒但只读了 3 次"这种事可诊断。
                attempts,
                ...(satisfied || !lastError ? {} : { last_error: lastError }),
              },
            });
            break;
          }
          // === ui.scroll — scroll page or element ===
          case 'ui.scroll': {
            const direction = params.direction || 'down';
            const amount = Math.max(-10000, Math.min(10000, Number(params.amount) || 500));
            // Pass target/direction/amount as JSON-encoded args — never
            // interpolate params.target into JS source, otherwise a malicious
            // caller can inject `target = "']); fetch('...') //"`.
            const target = typeof params.target === 'string' ? params.target : null;
            const js = `(function(t, d, a){
              if (t) {
                var el = ${findRefUtil.findRefExpr('t')};
                if (!el) return { ok: false, error: 'target not found' };
                el.scrollIntoView({ behavior: 'instant', block: 'center' });
                return { ok: true };
              }
              window.scrollBy(0, d === 'down' ? a : -a);
              return { ok: true };
            })(${JSON.stringify(target)}, ${JSON.stringify(direction)}, ${amount})`;
            const result = await pageManager.evaluate(js, tabId).catch((e) => ({
              ok: false,
              error: String((e && e.message) || e),
            }));
            // 以前这里写 `result || { ok: true }`：evaluate 返回 undefined 时也报成功。
            // 「命令发出去了」不等于「页面动了」—— 这个项目为这条判据付过代价
            // （不变量 5：任何写入必须 操作→回读→diff）。没有回执就如实说没有。
            send({
              jsonrpc: '2.0', id,
              result: result && typeof result === 'object'
                ? result
                : { ok: false, error: 'scroll produced no result from the page' },
            });
            break;
          }
          // === 网络抓包（可查询的 Network 面板）===
          // 列表/详情/清理/配置。错误码见 network_monitor.NETWORK_ERROR_CODES：
          // 不存在 / body 被淘汰 / body 拿不到 / 敏感头未开，各自独立，不静默 null。
          case 'ui.network_list': {
            const result = pageManager.networkList({
              tab: tabId,
              method: params.method,
              url_contains: params.url_contains,
              status: params.status,
              resource_type: params.resource_type,
              started_after: params.started_after,
              started_before: params.started_before,
              state: params.state,
              limit: params.limit,
              before_seq: params.before_seq,
            });
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.network_get': {
            // 这里**不**自带 try/catch：以前自带一份，catch 里 send 完继续往下走，
            // 最后落到统一的 noteCall(..., true) —— 于是"body 被淘汰"这类失败会被
            // 记成一次**成功**调用，错误日志里"崩溃前最近调用"就成了假证据。
            // 现在只有一个错误出口（外层 catch），它认 e.rpcCode 并回精确错误码。
            const result = await pageManager.networkGet(String(params.network_id || ''), {
              include_request_headers: params.include_request_headers === true,
              include_request_body: params.include_request_body === true,
              include_response_headers: params.include_response_headers === true,
              include_response_body: params.include_response_body === true,
              include_sensitive_headers: params.include_sensitive_headers === true,
              request_body_offset: params.request_body_offset,
              response_body_offset: params.response_body_offset,
              body_limit: params.body_limit,
            });
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.network_clear': {
            const result = pageManager.networkClear(tabId);
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          case 'ui.network_configure': {
            const result = pageManager.networkConfigure(tabId, {
              enabled: params.enabled,
              capture_bodies: params.capture_bodies,
            });
            send({ jsonrpc: '2.0', id, result });
            break;
          }
          // === ui.network_body — DEPRECATED，保留一个版本 ===
          // 按 url_pattern 选最近完成的匹配项（内部转 network_get），响应仍为
          // 旧形状 {body:string|null}。下一主版本删除。
          case 'ui.network_body': {
            const body = await pageManager.getNetworkBody(params.url_pattern || '', tabId);
            send({
              jsonrpc: '2.0', id,
              result: {
                body: body,
                deprecated: true,
                replacement: 'ui.network_list + ui.network_get',
                warning: 'ui.network_body is deprecated and keeps only the first 5000 chars of the newest finished match — use ui.network_list/ui.network_get for method, headers, POST body and paging',
              },
            });
            break;
          }
          // === ui.quit — let MCP clients shut down the browser gracefully ===
          // The agent owns the browser lifecycle; without this it has no way
          // to release the process after finishing a task.
          case 'ui.downloads': {
            // 下载此前**完全没人处理**：Electron 默认取消，agent 点"导出"只看到
            // success，然后什么都没有，连错误都没有。落盘路径可预期
            // （<userData>/downloads/<tabId>/），这里就是让 agent 问到"文件在哪儿"。
            const r = pageManager.downloads({ tab: tabId });
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          // === ui.download — 把当前页存进下载目录 ===
          // 用于"这一页本来就是一张图片/视频/PDF，我想留下文件"：
          // 浏览器把它显示出来了（见 shared/media_doc.cjs），但"要文件"这条路
          // 不能因此消失。工具条上那个「下载」按钮走的就是同一个实现。
          case 'ui.download': {
            const r = pageManager.downloadCurrent(tabId);
            send({ jsonrpc: '2.0', id, result: r });
            break;
          }
          // === ui.errors — 读主进程错误日志（本次进程的内存记录 + 文件路径）===
          // 存在的理由：界面里弹一个"js 崩溃"的原生框，栈只活在框里，点掉就没了。
          // 让调用方能主动问"刚才报过什么错"，不用靠人复述。
          // 历史（跨进程）在 path 指向的 JSONL 文件里；这里返回的是本次进程的。
          case 'ui.errors': {
            const r = recentErrors(params.limit, params.kind || null);
            send({ jsonrpc: '2.0', id, result: { ok: true, ...r } });
            break;
          }
          case 'ui.quit': {
            send({ jsonrpc: '2.0', id, result: { ok: true } });
            // Defer so the response actually flushes before the WS closes.
            if (onQuit) setTimeout(() => { try { onQuit(); } catch (e) {} }, 200);
            break;
          }
          default:
            send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
            break;
        }
        // 成功的调用只进环形缓冲（不落盘）：它的用处是"崩溃那一刻最近的上下文"，
        // 而不是给每次点击都记一行日志。
        noteCall(method, params, Date.now() - t0, true);
      } catch (e) {
        const errMsg = (e && e.message) || String(e);
        noteCall(method, params, Date.now() - t0, 'error: ' + errMsg);
        // 带 rpcCode 的是**可预期的业务失败**（记录不存在 / body 已被淘汰 /
        // 敏感头未开）：回精确错误码，但**不落盘** —— 它不是"主进程出问题了"，
        // 落盘只会把真正的 uncaught/崩溃淹掉。此前 ui.network_get 在自己的
        // catch 里这么做，代价是错误调用被记成了成功（见 AUDIT P2-1）。
        if (e && e.rpcCode) {
          send({ jsonrpc: '2.0', id, error: { code: e.rpcCode, message: errMsg, data: e.data || undefined } });
          return;
        }
        // RPC 层异常**必须落盘**。此前它只变成一句 JSON-RPC error 回给调用方，
        // 一旦客户端那边没截住（或用户只看到界面里闪一下），现场就永久丢了 ——
        // 事后既查不到崩在哪，也证不了"刚才是不是真的报过错"。
        recordError('ws_error', {
          method,
          params,
          message: errMsg,
          stack: String((e && e.stack) || '').slice(0, 8000),
        });
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: errMsg } });
      } finally {
        // 正常返回 / 异常返回 / 早退都算"这一句做完了"；只有进程在这中间被
        // native 段错误打掉时，黑匣子才会停在 run 上。
        flightEnd(flight);
      }
    });

    ws.on('close', () => {
      pageManager.unregisterClient(sessionId);
    });
  });

  return {
    // Resolves once the socket is actually bound (port 0 → ephemeral port known).
    // Rejects on listen failure —— 调用方必须处理，别让"起不来"变成静默。
    ready,
    // 监听失败的具体错误（null 表示正常）。给调用方拼提示用。
    get listenError() { return listenError; },
    // Actual bound port/address; null until ready.
    get port() { return bound ? bound.port : null; },
    // Security invariant: must be a loopback literal.
    get host() { return bound ? bound.address : null; },
    close: () => {
      for (const client of wss.clients) {
        try { client.terminate(); } catch (e) {}
      }
      wss.close();
    }
  };
}