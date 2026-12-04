# 身份池（profile）实现流程

> 配套文件：`docs/PROFILE-ACCEPTANCE.md`（验收标准）
> 分支：`feat/profile-isolation`（从 `main@v2.8.3` 切出）
> **硬约束：不安装、不替换 `/Applications/AI Browser.app`。** 全程只跑源码实例。

---

## 0. 环境与基线（Gate 0）

### 操作

```bash
cd /Users/Zhuanz/Documents/trae_projects/ai-browser
git checkout -b feat/profile-isolation
npm i                     # 仓库 node_modules 被清过，必须先装
npm test                  # 基线必须全绿
```

启动 dev 实例（独立端口 + 独立 userData，与线上互不影响）：

```bash
AI_BROWSER_PORT=9224 AI_BROWSER_USER_DATA=$HOME/.ai-browser-dev npm start
```

另开终端（**每条命令都要带 env**，否则会打到 9223 线上实例）：

```bash
export AI_BROWSER_PORT=9224 AI_BROWSER_USER_DATA=$HOME/.ai-browser-dev
ai-browser call ui.server_info
```

### 通过标准

- [ ] `npm test` 基线 0 失败（记录用例数）
- [ ] 9224 上 `ui.server_info` 返回 pid，且与 9223 的 pid 不同
- [ ] 线上实例（9223）仍可访问、未重启
- [ ] `git status` 干净

### 回滚

无代码改动，失败只处理环境（杀 dev 进程：`AI_BROWSER_PORT=9224 ai-browser call ui.quit`）。

---

## 1. 纯函数层：名字 → partition（Gate 1）

### 改动

- 新增 `src/shared/profile.cjs`
  - `PUBLIC = 'public'`
  - `normalizeName(raw)`：trim → NFKC → 小写；长度 1..32 字符；拒绝控制字符 / `/` / `\`；
    `public` 保留（大小写归一后仍等于 public 就表示公共池）
  - `partitionFor(name, base)`：`${base}@p-${sha256(name).slice(0,16)}`；`public` 直接返回 base
  - `resolveProfile({explicit, openerProfile, sessionProfile})`：显式 > opener > 默认 > public
  - `profileLimit()`：默认 16，`AI_BROWSER_MAX_PROFILES` 可覆盖
- 新增 `tests/test_profile_pure.js`

### 必须覆盖

- 中文名、大小写、前后空格、超长、控制字符
- `public` 保留字与 `PUBLIC` 大小写
- 同名字符串在任何调用顺序下 partition 相同
- `resolveProfile` 的四级优先级（尤其 opener 压过进程默认）
- base 变化时所有派生 partition 一起变化

### 通过标准

`npx vitest run tests/test_profile_pure.js` 全绿；`npm test` 无回归。

### 提交

`feat(profile): 名字到 partition 的纯函数与四级身份解析`

---

## 2. 会话池（Gate 2）

### 改动

- 新增 `src/main/session_pool.js`
  - 构造注入 `{ fromPartition, basePartition, limit, onSession }`（**不直接 import electron**，保证单测可跑）
  - `ensure(name)`：懒建、去重、计数、上限抛 `profile_limit`
  - `profileOf(session)`：WeakMap 反查；base session 固定返回 `public`
  - `list()`：registry + 实时 tabs/cookies
  - `partitionOf(name)`
  - registry 落盘 `<userData>/profiles.json`（**只存 created_at，partition 永远现算**；tmp+rename 原子写）
- 新增 `tests/test_session_pool.js`（假 session 工厂）

### 必须覆盖

- 同名两次 `ensure` 返回同一对象，工厂只被调一次
- 上限 16 时第 17 个抛 `profile_limit`
- `profileOf` 对 base session 返回 public，对未知 session 返回 null
- registry 读写原子性（模拟写失败不破坏旧文件）
- registry 丢失后 `partitionFor` 结果不变（**映射不依赖注册表**）

### 通过标准

`npx vitest run tests/test_session_pool.js` 全绿。

### 提交

`feat(profile): 可注入的会话池与不依赖注册表的映射`

---

## 3. PageManager：建页与继承（Gate 3）

### 改动

- `newTab(url, opts)`：`partition: this._pool ? this._pool.partitionOf(opts.profile) : config.viewPartition`
- `profileOfWebContents(wc)` 辅助：从 `wc.session` 反查，**不新增 per-tab Map**
- 两条弹窗路径（`ai:window_open`、`setWindowOpenHandler`）用 opener 的 session 反查身份
- `listTabs()`：非 public 时带 `profile`
- `installSessionHooks(session)`：改为"可多次调用、每次装到传入的 session"，不再覆盖单例；
  `downloadMonitor` / `mediaInline` / 权限 / client-hint 授权桶全部按 session 隔离
- `persistSessionCookies()`（在 index.js）：按池并行 + 4s 总 deadline + 跳过日志

### 必须覆盖

- 建页不带 profile ⇒ partition 仍是 `config.viewPartition`
- 弹窗继承（两条路径 + about:blank 占位）
- 每个 session 都装了权限与下载钩子（用一个新池的页触发 `will-download` 路径）
- client-hint 授权桶按 session 隔离（A 池的 Accept-CH 不影响 B 池）
- 关页后无身份残留（因为根本没有 per-tab 身份状态）

### 通过标准

相关单测全绿 + dev 实例上人工验证两条弹窗路径。

### 提交

`feat(profile): 建页按身份选池，弹窗从 opener 的 session 继承`

---

## 4. WS 契约（Gate 4）

### 改动

- `ui.hello`：接收并归一 `profile`；返回 `{ok, group_id, group, profile}`
- `ui.new_tab`：接收 `profile`；返回 `{tab, shown, group, group_id, profile}`
- `auto_workspace` 建的第一页使用连接默认 profile
- `ui.navigate`：收到 `profile` 直接 `{ok:false, error:'profile_not_supported'}`
- `ui.profile_list` / `ui.profile_delete`（WS-only，不进 MCP）
- `ensureGroup(..., {profile})`：组记录出生身份；收养要求身份一致
- 错误码：`invalid_profile` / `profile_limit` / `profile_in_use` / `profile_not_supported`

### 必须覆盖

- hello 的组回执含 id（此前只有 label）
- 新页回执含 group_id 与 profile
- 收养：换身份不接管旧组
- 删除有页的池被拒；删除无页的池后同名重开为空

### 通过标准

`tests/test_ws_handlers.js` + 新增 `tests/test_ws_profile.js` 全绿；dev 实例 CLI 冒烟通过。

### 提交

`feat(profile): WS 契约（hello / new_tab / 列表 / 删除 / 错误码）`

---

## 5. 主进程接线（Gate 5）

### 改动

- `index.js`：创建 SessionPool；`onSession` 里装钩子；启动页/菜单/人的 "+" 保持 public
- 退出路径：`persistSessionCookies` 遍历所有池
- 可选：`ui.server_info` 增加 `profiles: {count}`

### 通过标准

- dev 实例冷启动正常，公共池页面与 2.8.3 行为一致
- 5 个池各 1 页 → `ui.quit` ≤ 5s，重启后登录态都在

### 提交

`feat(profile): 主进程接线与退出时的多池固化`

---

## 6. MCP 层（Gate 6）

### 改动

- `mcp_server.js`：hello 带 `profile`（来自 `AI_BROWSER_PROFILE`）；`browse_tabs` 转发 `profile`
- `browse_navigate`：收到 `profile` 返回工具错误 + 提示
- `mcp_tools.js`：`browse_tabs` 增加 `profile` 参数
- **schema 瘦身单独一个提交**（先瘦身、后加参数），确保总字节 ≤ 17,200、工具数 18

### 通过标准

- `tests/test_api_budget.js` / `test_mcp_tools.js` 绿
- 工具数 18、总字节 ≤ 17,200
- MCP 侧 `browse_tabs {op:"new", profile:"a1"}` 真机可用

### 提交

分两个：
1. `chore(mcp): 压缩 browse_tabs/network 的重复描述，腾出版本预算`
2. `feat(mcp): browse_tabs 支持 profile`

---

## 7. 文档（Gate 7）

### 改动

- `skills/ai-browser/SKILL.md`：一行配方（预算 2600B，必须同步压缩）
- `skills/ai-browser/references/tabs.md`：完整章节 + 五条边界
- `examples/AGENT_INSTRUCTIONS.md`：一句
- `README-CN.md`：面向人的说明 + 边界
- 新增 `docs/PROFILE.md`：概念、优先级、错误码、排查

### 通过标准

`test_api_budget` / `test_skill_tool_refs` 绿；`rg 'profile'` 在四处都能找到。

### 提交

`docs(profile): 5 账号配方与边界说明`

---

## 8. 白盒复审（Gate 8）

不看"功能是否可用"，只看"哪里会意外地错"：

1. 逐条 diff 对照 INV-1..6。
2. 七条建页路径逐条核对身份来源（启动页 / 菜单 / 人的 + / `ai:window_open` / `setWindowOpenHandler` / `auto_workspace` / `ui.new_tab`）。
3. 所有 `session.` 调用点：确认没有"只装在 base 上"的漏网。
4. 所有 `cookies.` / `clearStorageData` / `setPermission*` 调用点：确认按池执行。
5. 并发：两个连接同时首次创建同名池；创建 + 删除同时发生。
6. 边界注入：`profile` 传对象 / 数字 / `null` / 空串 / 超长 / 控制字符。
7. 泄漏：池创建后 tab 关闭，`ui.profile_list` 的 tabs 数归零、cookies 不归零。
8. 崩溃一致性：registry 写一半被 kill，重启后仍能用同名池读到旧登录。
9. 兼容：`AI_BROWSER_VIEW_PARTITION` 覆盖时，所有派生池跟着走。
10. 资源：16 个池的 fd 数、RSS、退出耗时。

产出：`docs/PROFILE-VERIFICATION.md` 的白盒章节（每条附证据/命令/输出）。

---

## 9. 黑盒穷举（Gate 9）

按验收标准第 13 节 16 条逐条跑，另加：

- 三个不同真实站点（含一个会 302 跨域的、一个用弹窗登录的、一个纯静态的）
- 每个站点跑三种身份：public / a1 / a2
- 记录：页面标题、URL、`document.cookie` 长度（不记值）、`list_tabs` 的 profile、截图

产出：黑盒章节，逐条"通过/失败 + 证据"。

---

## 10. 收尾（Gate 10）

- [ ] 验收标准里 P0 全过
- [ ] `npm test` 全绿（记录最终用例数）
- [ ] 分支提交整理（每个 Gate 一个提交，信息含"为什么"）
- [ ] 是否合并 main / 发版：**由用户决定**（发版会替换正在使用的 App，必须显式确认）
- [ ] 工作记忆更新

---

## 附：每一步的通用纪律

1. **先写测试再改实现**（或同一次提交里成对出现），测试名带 AC 编号。
2. 每步只做一件事；跨步改动拆提交。
3. 任何失败先复现、再定位、再修；不允许"重跑一次就好了"。
4. 不改 `config.viewPartition` 的默认值。
5. 不引入新的 per-tab 可变状态。
6. 不在生产实例（9223）上做任何写操作。
7. 每步结束跑一次 `npx vitest run` 的相关子集；Gate 边界跑全量。
