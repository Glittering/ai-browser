# AI Browser — agent 接入

## 先别贴这份文件

```bash
npx -y @glittering0717/ai-browser skill install
```

装一次，之后**每次新会话自动发现**这些技能，不用重新教、也不用把下面内容粘进 system prompt：

| 技能 | 干什么 |
|---|---|
| `ai-browser` | 最小循环、卡住时反应、难搞页面 |
| `content-publish` | 发文到 CSDN / 知乎 / 掘金 |
| `read-webpage` | 读正文并总结 |

MCP 初始化会给客户端一段 `instructions`（我是谁、何时用我、最小循环）；技能补细节。

---

## 兜底：客户端不支持技能时

贴进 `CLAUDE.md` / `AGENTS.md`；其余查技能 `references/`。

```text
我可以用 ai-browser 操作一个真实可见的浏览器（MCP: browse_* 工具）。
**先确认 browse_* 在工具清单里**：没有 = MCP 没配，要求用户配；别用电脑操作凑合：不触发页面事件，保存旧值。

循环：browse_navigate {url} → browse_get_tree {subset:"interactive"} 取节点 id →
      browse_act {action:"click"|"type"|"setContent", target:id, text?}

改字段首选 browse_fill {field,value}：按字段名填、键形输入+blur、回读 matched。
**不要**用 evaluate 的 el.value= / el.click() 或外部电脑工具改 DOM：绕过框架状态，
看着变了、提交还是旧值。

success:true 只代表动作发出去了。证明生效：browse_diff 先 snapshot、操作后 diff 看 verdict；unchanged = 点错或没响应。
多账号：browse_tabs {op:"new",profile:"a1"} 同名同池，不传=公共池，弹窗/跳转继承。

卡住时的顺序：节点没有 → browse_wait 再重读树；有节点但操作失败 → 动作层问题（iframe /
canvas / 富文本），换动作不是换选择器；点了没反应 → browse_screenshot 看视觉 或
browse_network 看请求；怀疑掉登录 → browse_auth_state；都不是 → browse_errors。

需要人（登录/扫码/滑块/支付）：这轮回复里说一句，请用户操作，然后结束这轮等回话；
收到"好了"再 browse_get_tree 确认。没有 chat / message / ask_user 这类工具，别去调宿主的
临时对话能力。别编造凭据，别重试注定失败的点击。窗口是真的，人随时能抢鼠标。

收尾：browse_quit 关窗口和进程（人正在操作时别调）。
```

---

## 详细内容在哪

按需读，不要一次读完：

| 想知道 | 读 |
|---|---|
| 失败排查顺序、四条别做、省 token 读树参数 | `skills/ai-browser/references/troubleshooting.md` |
| canvas / 富文本 / 跨进程 iframe / 上传 | `skills/ai-browser/references/hard-pages.md` |
| 抓请求、从页面取结构化数据 | `skills/ai-browser/references/network.md` |
| 登录、表单、多标签、证明生效 | `skills/ai-browser/references/tasks.md` |
| 全部参数 | 工具 `inputSchema`（每轮都在） |

## 配置 MCP 服务器

见 `examples/mcp-config.json`，或：

```json
{ "mcpServers": { "ai-browser": {
  "command": "npx", "args": ["-y", "@glittering0717/ai-browser", "mcp"]
} } }
```

浏览器由 agent 在第一次调用时自己拉起，不需要你手动开。
