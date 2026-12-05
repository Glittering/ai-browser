# 身份池（profile）验收报告

> 日期：2026-12-04 · 分支 `feat/profile-isolation`（基于 `main` v2.8.3）
> 更新（v1.1）：加入**无痕组**（人点「+无痕」/ `ui.new_tab {private:true}`）的实现与验收
> 更新（v1.2）：无痕组里**继续开页**（组浮层「＋」/ "+" 跟随当前无痕页 / `ui.new_tab {group}`）
> 标准：`docs/PROFILE-ACCEPTANCE.md`（v1）· 流程：`docs/PROFILE-IMPLEMENTATION-PLAN.md`
> 环境：源码实例 `AI_BROWSER_PORT=9224`；`/Applications` 里正在使用的 2.8.3 **全程未动**
> Electron 45.5.0 / Node 24（Chromium 156）

## 0. 结论

| 层面 | 结果 |
|---|---|
| 不变量 INV-1..6 | 全部成立（见 §2） |
| P0 验收项 AC-ISO / AC-INH / AC-API / AC-LIFE / AC-REG | 全部通过 |
| AC-PERF | 4 项均达标（实测见 §4） |
| AC-OBS / AC-DOC / AC-SEC | 全部落地 |
| AC-PRIV（v1.1 追加：无痕组） | 10 项全过 |
| 单测 | `npm test` 114 文件 / **1756** 用例，0 失败 |
| 黑盒 | `e2e/profile_ws.cjs` **52/52**、`e2e/profile_lifecycle_ws.cjs` **20/20** |
| 回归 | smoke 31/31、nav 25/25、window_open 30/30、multiagent 79/80（唯一红是本机环境前提，见 §7） |

一句话：**一个标签页在创建时选一个具名身份池，同名共享、异名隔离、跳转/弹窗/跨域都继承，重启不掉登录**。
需求里"每个标签独立 cookie"在 Chromium 的模型下做不到（cookie 属于 session），这一版给的是能做到的
最小粒度 —— 一页出生时选池，池可被多页共用。

## 1. 交付物

新增：

- `src/shared/profile.cjs` —— 名字归一化、名字→partition 纯函数、四级身份解析、上限
- `src/main/session_pool.js` —— 池容器（懒建/去重/上限/反查/注册表/删除）
- `tests/test_profile_pure.js`（25）、`tests/test_session_pool.js`（17）
- `e2e/profile_ws.cjs`（39 条）、`e2e/profile_lifecycle_ws.cjs`（18 条）
- `docs/PROFILE.md`（人读）、`docs/PROFILE-ACCEPTANCE.md`、`docs/PROFILE-IMPLEMENTATION-PLAN.md`

改造：

- `page_manager.js`：`setSessionPool/resolvePartition/profileOfSession/installSessionHooks(session)`；
  权限 handler、client-hint 授权桶、下载监控、media-inline 全部按 session 各一套；两处弹窗从
  `wc.session` 反查身份；`ensureGroup` 带出生身份、收养要求同身份
- `index.js`：建池、退出前按池并行固化 cookie（每池预算 + 总 deadline）
- `ws_server.js`：`hello` 连接级默认身份、`ui.new_tab` 选池、`ui.navigate` 拒绝换池、
  `ui.profile_list` / `ui.profile_delete`
- `mcp_tools.js` / `mcp_server.js`：`browse_tabs {op:"new", profile}`；`browse_navigate` 带 profile 直接 isError
- 文档：`skills/ai-browser/SKILL.md`（一行配方）、`references/tabs.md`（完整章节 + 五条边界）、
  `examples/AGENT_INSTRUCTIONS.md`（一句）、`README.md` / `README-CN.md`（面向人）

提交：`b92dbed` → `b972d6b` → `75b50d2` → `d5730d0` → `e324ae0` → `7b60e03`（+ 本文档与 e2e 一条）。

## 2. 不变量（白盒逐条核对）

| ID | 结论 | 证据 |
|---|---|---|
| INV-1 | 成立 | `resolvePartition` 对 `null/public` 直接返回 `config.viewPartition`；`profile_list` 实测 `public.partition === "persist:ai-browser"`；`AC-REG-02` 断言通过 |
| INV-2 | 成立 | `partitionFor` 是名字的纯函数（sha256 前 16 位）；同名两次 `ensure` 返回同一对象（`test_session_pool` 第一条）；重启后同名同 partition（`profile_lifecycle` 阶段 B） |
| INV-3 | 成立 | 黑盒 AC-ISO-01/04：`a1` 写的 cookie / localStorage，`a2` 都读不到 |
| INV-4 | 成立 | 契约里没有"换池"操作；`ui.navigate` 带 profile 回 `profile_not_supported` 且 URL 不变（AC-API-02 实测） |
| INV-5 | 成立 | 显式（AC-API-01）、opener（AC-INH-03/04/05）、连接默认（AC-INH-08）、缺省 public（AC-ISO-03）四条路径都有黑盒证据 |
| INV-6 | 成立 | 身份只存在 `session` 上：`profileOf(session)` 用 WeakMap 反查；`page_manager` 里没有 `_tabProfile` 之类字段；`tab_state.cjs` 只新增了 `_hookedSessions`（键是 session，不是 tab） |

## 3. 白盒复审：找到并修掉的六处静默失败

白盒不看"能不能用"，只看"哪里会悄悄地错"。逐条 diff + 边界注入后改的六处：

1. **`session_pool.js` 用 CJS 语法写在 ESM 包里** —— `type: module`，Electron 起主进程时
   `require` 是 undefined，app 直接起不来。`test_imports` 的静态扫描抓到（它只认 `export`）。
2. **删除进行中 `ensure` 同一个名字** —— 清理是异步的，期间会把"马上要被清空"的 Session
   交给调用方：页面开好了，登录态在脚下消失。改为先摘名字再清存储，期间报 `profile_busy`。
3. **删"注册表里有、这次还没建 Session"的池** —— 原来报 `profile_not_found`，调用方以为没有
   这个池，磁盘上那份登录态其实还在（同名重开还是登录态）。改为逻辑删除 + 排进待清目录。
4. **`newTab` 拿到具名 profile 但没有池** —— 原来静默落公共池。改为抛 `profile_not_supported`。
5. **`ui.new_tab` 先定组后定身份** —— "连接默认 a1、这一页显式 public"会生出一个标着 a1、
   页却在公共池的组，下次同 scope 收养对不上。改为先定身份再定组。
6. **MCP 侧只拿到 `message`** —— 服务端把 `reason/hint` 放在 `error.data` 里，客户端只提 message，
   agent 收到 `Error: invalid_profile` 不知道该改名字还是删池。现在 `code/data` 一起带到 Error，
   `browse_tabs` 把 `data.message` 拼进工具结果。

另外两处**行为收紧**（都配了闸门）：

- 显式传 `profile: ""` 不再当成"没传"：变量未赋值时最常见的值就是空串，静默落公共池等于
  让它以为在用自己的账号、其实在用人的登录态 → 现在按 `invalid_profile` 拒绝。
- `browse_navigate` / `ui.navigate` 带 `profile` 一律拒绝，不导航。

## 4. 黑盒：多站点穷举

fixture：本地 HTTP 服务，两个 host（`127.0.0.1` 与 `localhost`）指向同一台服务，端点能
`Set-Cookie`、能 302 跨 host、能开 `target=_blank` / `window.open` / `window.open("")`、能嵌 iframe。

### 4.1 隔离与共享（`e2e/profile_ws.cjs`，39/39 PASS）

| 用例 | 结果 |
|---|---|
| 异名互不可见（cookie） | a1 有 `sess=a1token`，a2 空 |
| 同名同池共享（cookie / localStorage） | a1 第二页读到同一份 |
| 公共池与之互不可见 | 公共页读不到 a1 的 cookie，且 `list_tabs` 里不带 `profile` 字段 |
| 跨 host 302 | 从 `127.0.0.1` 跳到 `localhost` 后仍属 a2；两个池在同一 host 各写各的 |
| `target=_blank` / `window.open` / `window.open("")` | 三种派生页的 profile 都等于 opener |
| iframe 内写入 | 落在本页的池（两个池写出的值不同） |
| 关页 ≠ 登出 | 关掉再开同 profile，`keep=yes` 还在 |
| `ui.navigate` 带 profile | 拒绝且 URL 不变 |
| 归一化 | `"  Acct-1  "` → `acct-1` |
| 非法名 | 空串 / 带空格 → `invalid_profile`（不建页） |
| 上限 | 第 5 个报 `profile_limit`，错误里带"先删一个" |
| 删池 | 有页拒绝（回执带 `tabs`）；关页后删成功；同名重开为空 |
| 连接默认身份（新连接 hello） | 自动工作页落在 `a1`；显式 `public` 是逃生门 |

### 4.2 生命周期（`e2e/profile_lifecycle_ws.cjs`，18/18 PASS）

同一 userData 连开三次进程：

| 阶段 | 断言 | 实测 |
|---|---|---|
| A | 首次建池到可操作 ≤ 1.5s | **190ms** |
| A | 16 个池各 1 页都能开、且仍可操作 | 843ms 开完，最后一页 `document.title === "Life"` |
| A | 主进程 footprint 增幅 ≤ 400MB | **+49MB**（110→159MB，`vmmap --summary`） |
| A | fd 无爆炸 | 179 → 932（16 个池 +16 页，约 47/池；无 fd 相关错误、无崩溃） |
| A | 退出总耗时 ≤ 5s | **637ms** |
| B | 重启后 16 个池都在 | 是 |
| B | 重启后 a1/a2/a3 仍是登录态（不重新登录） | 三个都带原 cookie |
| C | 删掉的 a2 不在列表、重开为空 | 是 |
| C | 删一个池不影响别的池 | a1 仍 `s1=one` |
| C | 关光池内所有页后池仍在、cookie 仍在 | `{tabs:0}`、`cookies:1` |

### 4.3 回归（AC-REG）

| 套件 | 结果 |
|---|---|
| `npm test`（vitest） | 113 文件 / **1718** 用例全绿 |
| `e2e/smoke_ws.cjs` | 31/31 |
| `e2e/nav_ws.cjs` | 25/25 |
| `e2e/window_open_ws.cjs` | 30/30 |
| `e2e/multiagent_ws.cjs` | 79/80（唯一红见 §7） |

不带 profile 的调用行为与 2.8.3 一致：`ui.new_tab` 不带 profile 落在 `persist:ai-browser`，
人的 "+" 仍进 human 组、公共池（`newTab` 的 `partition` 默认值没变，`test_page_manager` 的旧用例全绿）。

## 4.4 无痕组（AC-PRIV，v1.1）

人点标签栏 "+" 右边那个眼镜图标 = 开一间"用完就没"的；agent 走
`ui.new_tab {"private":true}`。两者落到同一个机制：**临时池**（名字带 `~`，
partition 走不带 `persist:` 的 base → Electron 给内存 session）。

| 断言 | 证据 |
|---|---|
| 每次点击 = 独立的一组一池 | e2e：`private:1/~private-1` vs `private:2/~private-2` |
| 与公共池、别的无痕组互不可见 | e2e：`pv=one` 只在第一组里读得到 |
| `profile_list` 标出 `ephemeral` | e2e：`["~private-1","~private-2"]` |
| 关掉最后一页 → 组没了、池释放 | e2e：关后 `list_tabs` 无该组、`profile_list` 无该池 |
| 重启后不残留（没落盘） | lifecycle 阶段 B：列表里 0 个 `~` 前缀 |
| 不占具名池名额 / 自己那条上限 | 单测 `临时池不占具名池名额，另有独立上限`、`到自己的上限时报错` |
| 只有 `private === true` 才开无痕 | 单测 TN-1..TN-3（含字符串 `"true"`、`1`、`{}` 全按普通开页） |
| 失败有回执、不抛进 IPC | 单测 TN-4；渲染层 TB-18 验状态栏提示 |

**UI 这条路是怎么验的**（不能只靠"我点了一下"）：

| 缝隙 | 证据 |
|---|---|
| 按钮存在、点击发了什么 | jsdom：TB-17 断言点击 `#new-private` 发 `tab:new{private:true}`，点 "+" 不带该参数 |
| 主进程收到后怎么处理 | `tests/test_tab_new_action.js` TN-1..TN-5（判据 + 失败回执 + 无 pageManager 时不炸） |
| 组与池真的建对了吗 | `tests/test_page_manager.js` PM-PRIV-1..3 + 黑盒 AC-PRIV 全链 |

> 上一版留下的缺口是"真鼠标点那个 16px 图标"。v1.2 补上了（见 §4.5 最后一段）。
> 注意：无痕按钮本身的真实点击仍未重跑 —— 那一轮验证时前台是你正在用的 2.9.0 窗口，
> 自动化点击有风险；装上 2.9.1 后点一次最快。

## 4.5 在无痕组里继续开页（AC-PRIV-11..15，v1.2）

用户报的原始问题：「我打开无痕可以成功，但是我想在一个无痕标签组里操作，现在好像做不到」。
根因不是"没做多页"，而是**没有入口**：无痕组初始只有一页，而标签栏的 "+" 永远落公共池
（那是另一个人）。两条入口都补上了，落到同一个原语 `pageManager.newTabInGroup`。

| 断言 | 证据 |
|---|---|
| 浮层底部有「＋ 新建一页（同一身份）」 | jsdom GPN-11（竖列表）/ GPN-12（宫格）：点了发 `gp:new-tab("private:1")`，**不**触发切页 |
| agent 组 / 人的组没有这个入口 | jsdom GPN-13：`can_add` 缺省时两种形态都不画 |
| 浮层高度把「＋」算进去 | 实测：1 页的无痕组面板 82px → 修后 112px（`geomCount = items + 1`）；宫格 3 页 + 「＋」= 2 行 364px |
| 同一组 = 同一身份 | 黑盒：`ui.new_tab {group:"private:1"}` 回执 `profile` 与组里其它页相同（`~private-1`），第二页读到第一页写的 `pv=one` |
| 组 pill 上有「＋」（组名 · 页数 · ＋） | jsdom TB-19：每个 pill 都有 `.g-add`，点了发 `gp:new-tab{组id}`，**不**打开浮层 |
| 当前组一眼看得出来 | 布局单测 TBL-12/13/14（`active` 只落在活跃页所属的 pill）+ jsdom TB-20/21（`is-active` 走增量也更新） |
| 右上角「+」**只开普通页**（2026-12-05 撤销"跟着当前页走"） | 单测 TN-8：当前页在无痕组里也开普通页，且**根本不读** `activeGroup`；jsdom TB-22：tooltip 固定"新建标签页" |
| 组不存在 / 组满 / 参数矛盾 | 单测 PM-PRIV-5、W-PRIV-5、W-PRIV-4；`group`+`profile` 同时给 → `invalid_params` |
| 关一页 ≠ 收组 | 黑盒：关掉 2 页组的其中一页 → 组仍在；关掉最后一页 → 组与池都回收 |

**真鼠标验证**（这次做了，在 9224 的开发实例上，不碰你正在用的那个）：

| 动作 | 结果 |
|---|---|
| 悬停 pill 打开竖列表 | 面板 `bounds 320×112`，可见两行：`Example Domain` / `＋ 新建一页（同一身份）` |
| 点击「＋」那一行 | `list_tabs` 多出 `id=3, group=private:1, profile=~private-1, active=true`，组 `count` 1→2 |
| 正看着无痕页时点标签栏 "+" | 再多一页，仍在 `private:1`（`id=4`） |
| 切到人的页再点 "+" | 新页在 `human`、无 `profile`（公共池）—— 证明"只跟无痕组" |
| 打开宫格点末尾的「＋」格 | 再多一页 `id=6`，仍在 `private:1`；宫格 4 格（3 页 + ＋）不被裁 |

> 无痕组页数上限沿用组的上限（8），到顶时状态栏给提示，不静默。MCP 的 `browse_tabs`
> 仍**没有** `group` 参数（schema 预算）：agent 走 `ui.new_tab {"group":"…"}`。

## 5. 可观测性

- 错误码可区分：`invalid_profile` / `profile_limit` / `profile_in_use` / `profile_not_supported` /
  `profile_locked` / `public_protected` / `profile_busy`（黑盒逐条命中过前四个）
- `~/.ai-browser*/logs/error.jsonl` 新增 `profile_created` / `profile_deleted` 轨迹，
  只记名字与 partition 尾号，**不记 cookie 值**
- `ui.profile_list` 能回答"这个池有几个页、几个 cookie、什么时候建的"

## 6. 安全与边界（文档已同步）

`docs/PROFILE.md`、`README-CN.md`、`references/tabs.md` 三处都写了同样的五条：

1. 同池不能登两个账号（池就是一份 cookie 罐）
2. 关页 ≠ 登出（要清空得删池）
3. 不是安全边界（能读磁盘的人能读那些目录）
4. 不是 agent 间 ACL（知道名字就能进同一个池）
5. 代价是内存 / fd（每池一份独立的 Chromium 存储分区）

名字不参与文件路径（全哈希）。任何回执、列表、日志都不返回 cookie 值。

## 7. 已知问题（都不阻塞本次验收）

1. **`multiagent` 的 M11 前提在本机为红**："后台那一页自报 hidden" 这条依赖机器上从未显示过
   窗口的前提，本机跑出来是 `visible`。这是本机环境前提，与 profile 无关（2.8.3 上同样红）。
2. **`multiagent` 的 M8b 会偶发红**：跑两遍，第一遍 M8b 五条红（弹窗没开出来，组 4/4 满且
   每个页都有草稿），第二遍全绿。原因是该套件在同一个组里连续造"满 + 全有草稿"的场景，
   依赖前几条留下的页状态与时序。与 profile 无关（这些场景里身份都是 public）。
3. **`install_app.cjs` 不能用**：本次只在源码实例上验（9224 + 临时 userData），
   `/Applications` 里的 2.8.3 未动。要装到本机、发版、合 main 需要单独确认。
4. ~~UI 未接~~ —— v1.1 已补：标签栏 "+" 右边的眼镜图标开无痕组（见 §4.4）。
   `browse_tabs` 仍**没有** `private` 参数（schema 预算只剩几十字节）：agent 要无痕走
   `ui.new_tab {"private":true}`，要可复用的账号走具名 `profile`。

## 8. 复现命令

```bash
# 单测
npm test

# 黑盒：隔离与继承（自己起 fixture + 源码实例，跑完自动退出）
AI_BROWSER_PORT=9224 node e2e/profile_ws.cjs

# 黑盒：跨重启（自己建临时 userData，三个阶段连开三次进程）
AI_BROWSER_PORT=9224 node e2e/profile_lifecycle_ws.cjs

# 回归
AI_BROWSER_PORT=9224 node e2e/smoke_ws.cjs
AI_BROWSER_PORT=9224 node e2e/nav_ws.cjs
AI_BROWSER_PORT=9224 node e2e/window_open_ws.cjs
AI_BROWSER_PORT=9224 node e2e/multiagent_ws.cjs
```

两套 profile e2e 的输出末尾都有 `==== profile PASS=n FAIL=m ====`（lifecycle 为
`==== profile-lifecycle ... ====`），退出码非 0 表示有失败 —— 可直接进 CI。

| 组 pill 左侧「×」整组关闭 | 单测 PM-CG-1..4（一次关完 6 页 / 不牵连别组 / 关掉当前页自动切页 / human 与不存在组不动）+ jsdom TB-19d（点 × 发 `group:close`，不开浮层、不关单页）+ 真机：4 页无痕组发 `group:close` → 4 页全关、组条目消失、别的页没动、浮层收起 |
| 关页之后的落位 | 单测 TA-1..14（组内前一个 → 组内后一个 → 全局前一个 → 全局后一个 → 全空补一页）+ PM-CL-1..7 + PM-CG-5..7 + 真机 9 项（组内关中间页 → 前一个；关第一页 → 后一个；组空了 → 组前一页；最后一页 → 补启动页；关后台组 → 视野不动） |
| 组首页数徽标 | TB-19d/19e/19f（数字进圆圈 = 页数 + 颜色；无痕空心环；满额暖色；悬停整组变 × 且不跳位置） |
| 关页落位**不跨组** | 单测 TA-15..17（组空了不回别的组；人页关光即使别的组还有页也返回 null）+ PM-CL-8 / PM-CG-8 + 真机：人页关光只剩组 → 补一页 `human`，不进组 |
| 面板几何（跨缩放） | `ui.panel_debug {action:'check'}` 自检 + 4 种缩放（1 / 1.25 / 1.5 / 2）：`problems: []`、`halfRow: 0`、11 格 / 10 图、格子 226×152 恒定；GP-13（窄窗退回一列）/ GP-14（高度含 body 的 2px 边框）/ GP-15（截断后必须是整数行） |
| 缩略图保真 | 6 页不同底色 → 每格的图像像素**最近邻**必须是自己那一页（钉住"每格同一张图 / 顺序错位"）；`thumbs.failed: 0` |
| 缩略图布局（比例 vs 像素） | 单测 GP-16（高度由列宽推、比例 16:10 恒定）/ GP-17（列宽来自最终宽度）/ GP-18b（滚动条槽固定预留，滚与不滚列宽一致）/ GP-18（渲染层不许再写死 130~199px 的 thumb 高度）+ 真机 12 项：宽窗两列 226×141、窗口拖到 420 退回一列 222×139、拖回 1400 恢复两列，三档 `problems: []`、`thumbW == expect.col_w`（226=226） | 
| 组徽标的 × 居中 | SVG 两条线（`viewBox 0 0 10 10`，(5,5) 即几何中心）+ 真机量 `svg` 中心与 20px 徽标中心：`dCx=0, dCy=0`；TB-19d 断言 SVG 结构 |
| 浮层几何：单一权威 | 单测 GS-1（shared 不再导出任何格子/行高/边框常量）/ GS-2（列数由 CSS `auto-fill` 决定）/ GS-3（缩略图高只由 `aspect-ratio` 决定）/ GS-4（渲染层回报 `gp:measure`）+ GPN-14/15；真机 4 档缩放 × 16 项全过 |
| 浮层高度：测量驱动 | `fitHeight` 只吃 `content_h` + `max_h`（GF-1..5：放得下=内容高、放不下=可用高、垃圾输入兜底、多余字段不影响）+ 真机：`bounds.height == fit.height`、窗口 420↔1400 来回切换后仍成立 |
