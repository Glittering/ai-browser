// main/mcp_server.js — MCP server for AI Browser
// Exposes browse_web tool so Claude Code/Cursor/Codex can navigate, read, act on web pages
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startMcpHttpTransport } from './mcp_http_transport.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
// 启动逻辑与 CLI 共用一份（scripts/ensure_running.cjs）。曾经这里有一份私有实现，
// 结果 MCP 能自动拉起浏览器、CLI 不能 —— 同一件事两个行为。
import ensureMod from '../../scripts/ensure_running.cjs';
import skillMod from '../../scripts/skill.cjs';
import { MCP_TOOLS } from './mcp_tools.js';
import profileUtil from '../shared/profile.cjs';
import { MCP_INSTRUCTIONS } from './mcp_instructions.js';
import { actParams, networkParams } from './mcp_args.js';
import { evaluateGuardError } from '../shared/guards.js';
import { timeoutForTool } from '../shared/tool_timeout.js';
// 截图体积上限（与 WS 侧共用同一把尺）：超过就不把图塞进上下文。
import screenshotOpts from '../shared/screenshot_opts.cjs';
import { config, wsUrl } from '../shared/config.js';
import { VERSION } from '../shared/version.js';
import { createWsClient } from './mcp_ws.js';
import runtimeIdentityUtil from '../shared/runtime_identity.cjs';
import mcpToolValidation from '../shared/mcp_tool_validation.cjs';

const { validateToolArguments } = mcpToolValidation;

const WS_URL = wsUrl();
const WS_TIMEOUT = 15000;
const ELECTRON_PORT = config.wsPort;
const MCP_RUNTIME_IDENTITY = runtimeIdentityUtil.getRuntimeIdentity({ userDataDir: config.userDataDir });
const RUNTIME_EXPECTATION = runtimeIdentityUtil.makeRuntimeExpectation(MCP_RUNTIME_IDENTITY);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const { ensureRunning, checkPort } = ensureMod;

// Persistent WS client — one reused connection with incrementing ids.
// Lazy launch: no Electron is started at boot. The first browse_* call that
// fails to connect triggers `ensureRunning`, which starts Electron on demand.
//
// 2026-10-20: the launch logic moved to scripts/ensure_running.cjs so the CLI
// (`ai-browser call` / `ai-browser ensure`) shares ONE implementation with this
// server. Duplicating it here is what made "install and use" a two-step dance
// for CLI callers: MCP auto-started the browser, the CLI did not.
// 这个 MCP 进程的身份 —— 一次 agent 会话一个，进程内所有重连共用。
//
// 为什么需要它(2026-11-29 用户反馈"agent 开了一堆标签组")：组的归属以前是
// **一次 WS 连接**，而 mcp_ws 会自动重连 —— 浏览器重启、网络抖动、断线重试，
// 每重连一次就是一个新连接、一个新组，旧组带着页留在标签栏上。
// 现在由进程自己报一个稳定 key：进程内的重连复用同一组；
// 同一框架里开多个 agent（各自一个进程）仍然是各自独立的组 —— 它们干的事不一样。
const AGENT_KEY = `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

// 进程会死，身份不会 —— 这是第二个键，比 AGENT_KEY 活得久。
//
// 为什么还需要它（2026-11-29 第二轮，用户还是看到"一个 agent 开多个组"）：
// AGENT_KEY 是**进程**级的。客户端每开一次新会话就拉起一个新的 MCP 进程，
// 于是每次都是新 key、新组；上一组的页还留着，就又多一组。实测：连续起两个
// MCP 进程各导航一次 → 标签栏两个组（Agent 37 / Agent 41）。
//
// scope 由"客户端名 + 工作目录"算出来，跟进程无关：同一个客户端在同一个项目里
// 干活，不论换了多少次进程，浏览器那边都能认出是同一个人，把上一次的组接回来。
// 同一框架里**同时**开两个 agent 不会被合并：收养只发生在"组里没人用"的时候，
// 先到的占着组，后到的只能新建。
//
// AI_BROWSER_AGENT_SCOPE 可以手动指定（想让某类任务单独占一组时用）。
const AGENT_SCOPE = agentScope();

const wsClient = createWsClient({
  url: WS_URL,
  timeout: WS_TIMEOUT,
  ensureRunning: () => ensureBrowser(),
  // 自报家门：告诉浏览器"我是一个 agent"，于是它会给我一块自己的标签组
  // （默认目标永远是组里我自己的页，绝不开在人眼前那一页上）。
  // 名字只用于标签栏上那个小圆点旁边的文字，猜不出来就留空让服务端编号。
  // key 是**进程**的身份（重连不变），scope 是**agent** 的身份（换进程也不变）。
  // AI_BROWSER_DEBUG_HELLO=1 时把这几个字段打到 stderr —— 排查"组怎么分的"用。
  hello: (() => {
    const payload = {
      label: agentLabel(),
      auto_workspace: true,
      key: AGENT_KEY,
      scope: AGENT_SCOPE,
      runtime_expectation: RUNTIME_EXPECTATION,
    };
    // 进程默认身份：一个 agent 干一个账号时，全程不用每次带参数。
    // 非法值只在 stderr 提示、不发出去 —— 发出去会让 hello 直接失败，
    // 整个 MCP 进程连不上浏览器，代价远大于"退回公共池"。
    const rawProfile = String(process.env.AI_BROWSER_PROFILE || '').trim();
    if (rawProfile) {
      try { payload.profile = profileUtil.normalizeName(rawProfile); }
      catch (e) { console.error('[hello] invalid AI_BROWSER_PROFILE ignored:', e.message); }
    }
    if (process.env.AI_BROWSER_DEBUG_HELLO) console.error('[hello]', JSON.stringify(payload));
    return payload;
  })(),
});

/**
 * 算一个跨进程稳定的 agent 身份。
 *
 * 工作目录是"这个 agent 在给哪个项目干活"的代理：同一个项目 → 同一个身份，
 * 不同项目 → 各占一组。cwd 不可靠时（`/` 或家目录 —— 有些客户端不从工作区
 * 启动子进程）退回 ppid，至少同一台机器上的不同客户端不会撞在一起。
 */
function agentScope() {
  const label = agentLabel() || 'agent';
  const explicit = String(process.env.AI_BROWSER_AGENT_SCOPE || '').trim();
  if (explicit) return `${label}:${explicit.slice(0, 60)}`;
  let cwd = '';
  try { cwd = process.cwd(); } catch (_) { cwd = ''; }
  const weak = !cwd || cwd === '/' || cwd === os.homedir();
  const anchor = weak ? `ppid:${process.ppid}` : cwd;
  return `${label}:${createHash('sha1').update(anchor).digest('hex').slice(0, 10)}`;
}

/** 从环境推断是哪个客户端在驱动我。猜不出来就返回空串（服务端会编 "Agent N"）。 */
function agentLabel() {
  const env = process.env;
  const explicit = String(env.AI_BROWSER_AGENT_NAME || '').trim();
  if (explicit) return explicit.slice(0, 24);
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'Claude';
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT) return 'Cursor';
  if (env.TRAE_ENV || env.TRAE_AGENT) return 'Trae';
  if (env.CODEX_HOME || env.OPENAI_CODEX) return 'Codex';
  if (env.CLINE_ACTIVE) return 'Cline';
  return '';
}

/** 拉起浏览器（幂等）。失败时抛带原因的 Error，由 mcp_ws 并进最终错误信息。 */
async function ensureBrowser() {
  const info = await ensureRunning({
    port: ELECTRON_PORT,
    log: (m) => console.error('[mcp] ' + m),
  });
  return info.running;
}

function createMcpServer() {
const server = new Server(
  { name: 'ai-browser-mcp', version: VERSION },
  // resources/prompts 声明为空能力：协议要求即使一个都没有也要正常应答这两个
  // list 请求（部分目录扫描器，如 Smithery，会把 "Method not found" 记为健康
  // 检查失败）。能力清单保留声明，客户端据此知道服务端支持该方法族。
  //
  // instructions：客户端会把它拼进 system prompt，是协议里唯一能让服务端主动
  // 说"我是什么、什么时候用我"的地方。此前这一位是空的，agent 只看到一份
  // 名字像通用动词的工具清单 —— 用户说"用 ai-browser"，新会话根本不知道那是
  // 什么。内容与成本见 ./mcp_instructions.js。
  { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: MCP_INSTRUCTIONS }
);

// Tool definitions — curated minimal MCP_TOOLS (see mcp_tools.js). Kept small
// to reduce per-message token cost; low-frequency/flow capabilities live in
// skills/ (ai-browser + read-webpage / content-publish) and its references/.
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: MCP_TOOLS
}));

// 无资源 / 无提示词模板 —— 返回空集合而不是 protocol error。
server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));

// Tool execution
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  // Validate against the same schema returned by tools/list. This boundary runs
  // before the switch so malformed arguments cannot reach WS or page handlers.
  const toolDefinition = MCP_TOOLS.find((tool) => tool.name === name);
  if (toolDefinition) {
    const validation = validateToolArguments(toolDefinition, args);
    if (!validation.valid) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: 'invalid_arguments',
            tool: name,
            issues: validation.issues,
          }),
        }],
        isError: true,
      };
    }
  }

  switch (name) {
    case 'browse_navigate': {
      if (args.profile !== undefined && args.profile !== null) {
        // 导航不能换身份（session 在创建时定死）。以前多传的参数会被丢掉、
        // 页面照常跳转，agent 以为换了账号，其实还在原池里。
        return {
          content: [{ type: 'text', text: JSON.stringify({
            ok: false,
            error: 'profile_not_supported',
            hint: 'profile is fixed at tab creation: browse_tabs {op:"new", profile:"...", url:"..."} then act on that tab.',
          }) }],
          isError: true,
        };
      }
      const result = await wsClient.call('ui.navigate', {
        url: args.url,
        tab: args.tab,
        wait_until: args.wait_until || undefined,
      }, { timeoutMs: timeoutForTool('browse_navigate', args) });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_get_tree': {
      const result = args.changes_since !== undefined
        ? await wsClient.call('ui.get_changes', { since: args.changes_since, tab: args.tab })
        : await wsClient.call('ui.get_tree', {
          focusedOnly: args.focused_only || false,
          ax: args.ax === true ? true : undefined,
          subset: args.subset || undefined,
          mode: args.mode || undefined,
          tab: args.tab
        });
      // Don't truncate mid-JSON — a sliced JSON string is unparseable and
      // worse than no data. Return the full tree; MCP transport handles
      // large messages fine.
      return {
        content: [{
          type: 'text',
          text: JSON.stringify(result)
        }]
      };
    }

    case 'browse_act': {
      // 参数映射收在 mcp_args.js 单点完成：schema 对 agent 暴露分组，
      // page_manager 只认扁平。旧扁平参数继续被接受（向后兼容）。
      const result = await wsClient.call('ui.act', {
        action: args.action,
        target: args.target,
        params: actParams(args),
        tab: args.tab
      }, { timeoutMs: timeoutForTool('browse_act', args) });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_fill': {
      // 语义级写操作：字段名 → 定位 → 受信输入 → 回读。转发 field/value，
      // tab 交给 WS 层的 session 默认（schema 不暴露，省字节）。
      const result = await wsClient.call('ui.fill', {
        field: args.field,
        value: args.value,
      }, { timeoutMs: timeoutForTool('browse_fill', args) });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_evaluate': {
      const js = String(args.js || '');
      // Defense-in-depth via the shared single-source guard: contextIsolation
      // already blocks Node access, but reject obvious Node exfil patterns + cap
      // length before forwarding. Same contract as the raw WS ui.evaluate path.
      const guardErr = evaluateGuardError(js);
      if (guardErr) {
        // 工具结果形式的错误（isError:true），而不是 -32603：目录审核与客户端
        // 都会实际调用一次工具，不透明的 internal error 会被当成"坏了"。
        return { content: [{ type: 'text', text: `Error: ${guardErr}` }], isError: true };
      }
      // frame_ref 必须转发：旧版这里只传 js/tab，schema 却承诺了"显式指定运行帧"，
      // 于是 agent 传了也照样在顶层帧跑、对 iframe 内元素返回 null —— 不报错、
      // 只是拿不到（同类事故第 5 次，见 docs/AUDIT-2026-10-30.md P1-1）。
      // tests/test_mcp_forwarding.js 用表驱动钉住"声明即转发"。
      const result = await wsClient.call('ui.evaluate', {
        js,
        tab: args.tab,
        frame_ref: args.frame_ref || undefined,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_scroll': {
      const result = await wsClient.call('ui.scroll', {
        direction: args.direction || 'down',
        amount: args.amount,
        target: args.target,
        tab: args.tab
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_wait': {
      const result = await wsClient.call('ui.wait', {
        condition: args.condition,
        target: args.target,
        text: args.text,
        timeout_ms: args.timeout_ms,
        tab: args.tab
      }, { timeoutMs: timeoutForTool('browse_wait', args) });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_auth_state': {
      const result = await wsClient.call('ui.auth_state', { tab: args.tab });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_screenshot': {
      // 图片走 MCP 原生 image content（客户端能直接渲染），摘要走 text。
      // 超大图（默认 >512KB base64）只回摘要：塞进上下文会挤爆调用方的
      // token 预算，而"这张图太大"本身就该让它换 jpeg/换 clip。
      const result = await wsClient.call('ui.screenshot', args);
      if (result.ok && typeof result.data === 'string' && (result.bytes || 0) <= screenshotOpts.MAX_DATA_URL_CHARS) {
        const meta = { ...result };
        delete meta.data;
        return {
          content: [
            { type: 'image', data: result.data, mimeType: result.mime },
            { type: 'text', text: JSON.stringify(meta) },
          ],
        };
      }
      const slim = result.ok ? { ...result, data: undefined, truncated: true } : result;
      return { content: [{ type: 'text', text: JSON.stringify(slim) }] };
    }

    case 'browse_tabs': {
      // 4 个单动词工具（list/new/close/set_active）合并为一个。
      // 理由：它们操作同一个实体（标签页），每个只承载一个动词，是工具数量
      // 膨胀里最没有道理的一种。合并后参数只有 op/tab/url 三个。
      const op = args.op;
      if (op === 'list') {
        const result = await wsClient.call('ui.list_tabs', {});
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (op === 'new') {
        // show 不传 = 后台新建：agent 开页面不该把人正在看的那一页顶掉。
        // 这是"多 agent / 无头式运行"的默认语义，见 shared/tab_route.cjs。
        const params = { url: args.url || null };
        if (args.show !== undefined) params.show = args.show === true;
        // 原样转发，让服务端统一归一化/报错（invalid_profile / profile_limit
        // 都要以 isError 回到 agent 手里，而不是变成协议错误）。
        if (args.profile !== undefined && args.profile !== null) params.profile = args.profile;
        try {
          const result = await wsClient.call('ui.new_tab', params);
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        } catch (e) {
          // group-full 这类执行期错误必须回到 agent 为止，以 isError 工具结果
          // 呈现（tool-result-form），而不是逃成 JSON-RPC protocol error。
          //
          // 错误码在 message 里，可操作的细节在 data 里（reason / profile / message）。
          // 只回 message 的话，agent 看到 `Error: invalid_profile` 仍然不知道该改
          // 名字、该删池还是该换 tab；把 data.message 一起带上它才能自己修好。
          const d = (e && e.data) || {};
          const reason = d.reason || (e && e.message) || 'error';
          const msg = d.message && d.message !== reason ? reason + ' — ' + d.message : reason;
          return { content: [{ type: 'text', text: `Error: ${msg}` }], isError: true };
        }
      }
      if (op === 'close') {
        const result = await wsClient.call('ui.close_tab', { tab: args.tab });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (op === 'switch') {
        // 只换目标、不抢视野：agent 说"切到这个标签页"通常只是想说
        // "接下来都在这页上干活",不该把人的窗口内容换掉。但 agent 自己主动
        // 要看（比如交代"请在浏览器里看这个"）时,可以传 show:true —— 这正是
        // tasks.md 里 "switch tab show:true" 的用法:同时把这一页顶到用户眼前
        // 并设为默认目标。
        const result = await wsClient.call('ui.set_active_tab', {
          tab: args.tab,
          show: args.show === true,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (op === 'window') {
        const params = args.visible === undefined ? {} : { visible: args.visible === true };
        const result = await wsClient.call('ui.window', params);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      return {
        content: [{ type: 'text', text: `Error: unknown op "${op}" — use list / new / close / switch / window` }],
        isError: true
      };
    }

    case 'browse_network': {
      const p = networkParams(args);
      const isListLike =
        args.operation === 'list' || args.operation === 'configure' || args.operation === 'clear';
      const result = isListLike
        ? await wsClient.call('ui.network_' + args.operation, {
            tab: p.tab,
            method: p.method,
            url_contains: p.url_contains,
            status: p.status,
            resource_type: p.resource_type,
            state: p.state,
            started_after: p.started_after,
            started_before: p.started_before,
            limit: p.limit,
            before_seq: p.before_seq,
            enabled: p.enabled,
            capture_bodies: p.capture_bodies
          })
        : await wsClient.call('ui.network_get', {
            tab: p.tab,
            network_id: p.network_id,
            include_request_headers: p.include_request_headers,
            include_request_body: p.include_request_body,
            include_response_headers: p.include_response_headers,
            include_response_body: p.include_response_body,
            include_sensitive_headers: p.include_sensitive_headers,
            request_body_offset: p.request_body_offset,
            response_body_offset: p.response_body_offset,
            body_limit: p.body_limit
          });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_canvas': {
      const op = args.operation;
      if (op === 'list') {
        const result = await wsClient.call('ui.canvas_list', { tab: args.tab });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (op === 'read') {
        const result = await wsClient.call('ui.canvas_read', {
          tab: args.tab,
          canvas_id: args.canvas_id,
          view: args.view,
          since_seq: args.since_seq,
          limit: args.limit,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (op === 'configure') {
        // reload 必须转发：hook 对"安装之前已经画完"的内容无能为力，重载是拿到
        // 完整绘制历史的唯一办法（hard-pages.md 就是按这个教 agent 的）。
        // 曾被漏在这里 —— schema 也没声明，于是文档教的"现装现读"静默无效。
        const result = await wsClient.call('ui.canvas_configure', {
          tab: args.tab, mode: args.mode, clear: args.clear, reload: args.reload,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (op === 'capture') {
        // 视觉兜底：会消耗调用方的视觉 token，因此只在语义层读不懂时用。
        const result = await wsClient.call('ui.canvas_capture', { tab: args.tab, canvas_id: args.canvas_id });
        const data = result && result.data_base64;
        if (!data) {
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        }
        return {
          content: [
            { type: 'text', text: JSON.stringify({ ...result, data_base64: undefined }) },
            { type: 'image', data, mimeType: result.mime_type || 'image/png' },
          ],
        };
      }
      throw new Error('browse_canvas: unknown operation ' + String(op));
    }

    case 'browse_diff': {
      const op = args.operation;
      if (op === 'snapshot') {
        const result = await wsClient.call('ui.snapshot', {
          tab: args.tab, js: args.js, label: args.label, frame_ref: args.frame_ref,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      if (op === 'diff') {
        const result = await wsClient.call('ui.diff', {
          tab: args.tab, snapshot: args.snapshot, js: args.js,
          rearm: args.rearm, forget: args.forget, frame_ref: args.frame_ref,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      throw new Error('browse_diff: unknown operation ' + String(op));
    }

    case 'browse_capabilities': {
      const result = await wsClient.call('ui.capabilities', {
        tab: args.tab, include_network: args.include_network, network_limit: args.network_limit,
        // deep: 「实例在闭包里」那一类。作为参数而不是独立工具 —— capability
        // 探测本来就是一件事，拆成两个工具等于让 agent 多付一次往返，
        // 还会让它在「no app object on window」之后不知道该不该再问一句。
        deep: args.deep, frame_ref: args.frame_ref,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_repaint': {
      // "The window shows a stale page" has no observable state to detect (the
      // DOM tree and evaluate already report the NEW page while the screen shows
      // the OLD one), so the agent's only handle on it is an explicit request.
      // Until now this was reachable over the raw WS only, which left MCP-only
      // agents — the common case — with no fallback for the exact symptom this
      // was built for.
      const result = await wsClient.call('ui.repaint', { tab: args.tab });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_downloads': {
      const result = await wsClient.call('ui.downloads', { tab: args.tab });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_errors': {
      // 只读：读主进程错误日志（本次进程的内存记录 + 落盘文件路径）。
      // 用途是"事后自查"——界面里弹过框、或者某个动作莫名其妙失败时，
      // 这里能看到 stack 与出错那一刻最近的调用上下文。
      const result = await wsClient.call('ui.errors', { limit: args.limit, kind: args.kind });
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'browse_quit': {
      // Fire and forget — the WS server closes before we'd get the response.
      try { await wsClient.call('ui.quit', {}); } catch (e) {}
      return { content: [{ type: 'text', text: 'AI Browser shutting down' }] };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
});

  return server;
}

async function main() {
  // Lazy loading: do NOT spawn Electron here. It used to start at MCP-server
  // boot via ensureElectronRunning(), which made every MCP client launch pull up
  // ai-browser even before any browse_* tool was called. Now Electron is brought
  // up on first use, inside wsClient's connection-retry loop (via ensureRunning).
  const listening = await checkPort(ELECTRON_PORT);
  if (!listening) console.error('[mcp] ai-browser not running — will auto-start on first browse_* call');

  // 技能漂移提示：package upgrade 不会刷新用户目录里的技能副本，agent 会继续
  // 照着旧说明操作（实测有机器停在 2.1.1 而包已 2.4.1，缺 tabs.md 整节）。
  // 只提示、不自动写盘 —— 启动过程不该有副作用，也可能根本没有写权限。
  try {
    const stale = skillMod.drift();
    if (stale.length) {
      const s = stale[0];
      const why = s.contentOnly ? `changed (still ${VERSION})` : `${s.from} -> ${VERSION}`;
      console.error(
        `[mcp] skills out of date (${s.target}/${s.skill} ${why})` +
          (stale.length > 1 ? ` and ${stale.length - 1} more` : '') +
          ' — run `ai-browser skill install` to refresh'
      );
    }
  } catch {
    // 技能目录存在与否绝不能影响 MCP 启动
  }

  if (process.env.AI_BROWSER_MCP_TRANSPORT === 'http') {
    await startMcpHttpTransport({ createServer: createMcpServer });
  } else {
    const server = createMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // stderr is for logging only; stdout is the MCP protocol
    console.error('AI Browser MCP server started (stdio, lazy Electron)');
  }
}

main().catch((e) => {
  console.error('MCP server fatal:', e.message);
  process.exit(1);
});