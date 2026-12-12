# 从 2.x 升级到 3.0

3.0 没有删工具、没有改参数名，**raw WebSocket 的 `ui.*` 一个都没动**。它改的是
**读回执的语义**：以前"没读到"和"读到了、内容就是空"在很多地方同一个结果，
agent 只能猜；现在每个字段都带来源与状态，读不到就说读不到。

一句话判断你要不要动手：**如果你把 `false` / `0` / 空数组当成"确认没有"，就要改。**

## 变了什么

| 场景 | 2.x | 3.0 |
|---|---|---|
| `ui.get_tree` 的来源 | 只有结果，不知道树是 DOM 还是 AX 抽的 | 带 `context.sources`：`tree` / `dom_context` / `ax_context`，每条 `status` ∈ `not_requested \| complete \| failed \| timed_out`，失败带封闭 `reason_code` ∈ `bridge_read_error \| ipc_error \| deadline_exceeded` |
| DOM 上下文采集失败 | 连已经拿到的树一起丢掉 | 树保留；`read_ok:false` + `read_error` ∈ `tree-read-failed \| context-read-failed`；异常文本不进回执 |
| `ui.wait {condition:"modal_appeared"}` 全程读不到 | `satisfied:false`（假装确认"没有弹窗"） | `satisfied:null` + `observation_status:"unavailable"` + `last_error` 封闭理由码 |
| `browse_auth_state` 读失败 | `logged_in:false`（等于说"你没登录"） | `logged_in:null`（未知）+ `read_status:"failed"\|"timed_out"`；不返回 url/auth_wall/evidence |
| `page_coverage` 量不出来 | `ratio:0` | `ratio:null` + `unmeasurable` ∈ `tree_unavailable \| dom_context_unavailable \| coverage_stats_missing \| canvas` |
| `context.modals` | DOM 与 AX 条目混在一起 | 按来源分开，不合并、不配对；AX 条目的 `header` 是节点可访问名，DOM 条目只认显式 `aria-label`/`aria-labelledby` |

## 怎么改（都是机械替换）

```js
// ① "没有弹窗"的判据
- if (waitResult.satisfied === false) { /* 确认没有弹窗 */ }
+ if (waitResult.satisfied === false && waitResult.observation_status === 'complete') { /* 确认没有 */ }
+ else if (waitResult.satisfied === null) { /* 读不到，重试或如实告诉用户"看不到" */ }

// ② "有没有登录"的判据
- if (!auth.logged_in) { /* 让用户登录 */ }
+ if (auth.logged_in === false) { /* 让用户登录 */ }
+ else if (auth.logged_in === null) { /* 不知道，别催用户重新登录 */ }

// ③ "页面读到了多少"的判据
- if (cov.ratio < 0.3) { /* 页面可能没加载好 */ }
+ if (cov.ratio === null) { /* 量不出来，别当成 0% */ }
+ else if (cov.ratio < 0.3) { /* 真的偏低 */ }

// ④ 想知道这棵树是谁给的
- const fromAx = /ax/i.test(someGuess);
+ const fromAx = tree.context.sources.tree.source === 'ax';   // 'dom' | 'ax'
```

`read_ok` 仍然存在（`tree` 与 `dom_context` 都 complete 才为 `true`），旧代码不会
突然报错 —— 只是它现在能更精细地告诉你**是哪一层失败**。

## 为什么这么改

"读失败"被写成"确认没有"是最贵的一类错误：agent 会据此做出确定性的结论
（这页没有表单、用户没登录、页面是空的），而错的不是它的推理，是我们给它的证据。
所以 3.0 让**未知只能是未知**：`null` 就是 `null`，理由码是封闭枚举，日志里的
异常文本永远不进公开载荷。

## 没有变的

- 所有工具名与参数名。
- 所有 `ui.*` raw WS 方法。
- `browse_act` 的 `effect_state` 语义。
- 标签页 / 标签组 / 身份池（profile）的所有行为。
- 配置文件与目录约定（`~/.ai-browser`）。

## 升级方式

MCP 客户端启动时会重新拉工具列表与描述，所以**新会话自动生效**，不需要改配置。
桌面 App 直接装新包即可，用户数据目录不动，登录态保留。

## 平台说明

3.0 起提供 macOS（arm64 / x64）、Windows（免安装 zip）、Linux（x64 tar.gz）三平台产物。
Windows 的 NSIS 安装器需要 makensis，构建机为 Apple Silicon 且无 Rosetta，本次未产出；
免安装 zip 是完整可用的产物，解压后运行 `AI Browser.exe` 即可。
