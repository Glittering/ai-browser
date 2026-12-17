# 身份池（profile）验收标准

> 版本：v1（2026-12-04）
> 范围：P0（隔离 + 共享 + 继承 + 生命周期 + 契约 + 回归）
> v1.1（2026-12-04）：追加 §14 无痕组（人点「+无痕」/ `ui.new_tab {private:true}`）
> 不在范围：per-profile 代理、UA/时区差异化、agent 间权限隔离、profile 重命名、MCP 独立工具
>
> **验收环境**：源码实例 `AI_BROWSER_PORT=9224`、`AI_BROWSER_USER_DATA=~/.ai-browser-dev`。
> 全程不安装、不替换 `/Applications` 里正在使用的 2.8.3。所有判定以 dev 实例为准。

---

## 0. 一句话目标

一个标签页可以在**创建时**选择一个具名身份池；同名池共享 cookie / 本地存储 / 缓存，异名池互不可见；
不选则落在现有的公共池；页面跳转、换域名、弹窗、新窗口都**不会**让身份丢失或串味。

---

## 1. 不变量（任何一条不成立即整体不通过）

| ID | 不变量 | 判定方式 |
|---|---|---|
| INV-1 | 不传 profile 且进程无默认时，落在 `persist:ai-browser`，这个字符串一个字都不变 | 源码断言 + 升级后旧登录仍在 |
| INV-2 | profile 名相同 ⇒ 同一个 partition；跨调用、跨连接、跨进程、跨重启都成立 | 多次创建后比较 `ui.profile_list` 的 partition 字段 |
| INV-3 | profile 名不同 ⇒ 不同 partition，cookie / 本地存储 / 缓存互不可见 | 本地双站 e2e |
| INV-4 | 身份是创建期属性，运行期不可变；没有"把已有页换池"的接口 | 契约表里不存在该操作 |
| INV-5 | 新 webContents 的身份按 `显式 > opener 的 session > 进程默认 > public` 解析 | 三条创建路径分别验 |
| INV-6 | 不存在与 session 平行的 per-tab 身份状态（无 `_tabProfile`） | 静态检查 + `tab_state.cjs` 未新增登记项 |

---

## 2. 隔离与共享（AC-ISO）

测试站点：本地 HTTP 服务，至少两个 host（`127.0.0.1` 与 `localhost`），端点能 set-cookie / 回显 cookie / 写 localStorage。

| ID | 场景 | 通过标准 |
|---|---|---|
| AC-ISO-01 | 同 host，两个标签分别用 `a1` / `a2` | `a1` 写入的 cookie，`a2` 读不到；反向亦然 |
| AC-ISO-02 | 同 host，两个标签都用 `a1` | 页 A 写入后，页 B 能读到（同名同池） |
| AC-ISO-03 | 同 host，一页用 `a1`、一页不传 | 公共页读不到 `a1` 的 cookie；`a1` 读不到公共页的 cookie |
| AC-ISO-04 | 同一 `a1` 下两页写 localStorage | 两页共享；`a2` 下同 origin 读不到 |
| AC-ISO-05 | `a1` 登录态 + 关闭该页 + 重新开同 profile | 仍是登录态（关页 ≠ 登出） |
| AC-ISO-06 | 公共池原有登录态 | 升级后仍存在（用 dev 实例里预先在公共池登录的测试站点验证） |

## 3. 创建、继承与导航（AC-INH）

| ID | 场景 | 通过标准 |
|---|---|---|
| AC-INH-01 | `browse_tabs {op:"new", profile:"a1"}` | 回执 `{tab, group_id, group, profile:"a1", shown}`；随后不带 tab 的 act 打这一页 |
| AC-INH-02 | 不传 profile | 回执 `profile:"public"`；`list_tabs` 该页**不带** `profile` 字段 |
| AC-INH-03 | `<a target="_blank">` | 新页 profile 与 opener 相同 |
| AC-INH-04 | `window.open(url)` | 新页 profile 与 opener 相同 |
| AC-INH-05 | `window.open("")` 后再赋 `location` | 占位页与最终页都是 opener 的 profile（两条 IPC 路径都验） |
| AC-INH-06 | 302 跳转到另一个 host | 目标页仍是同一 profile（`list_tabs` 的 profile 不变） |
| AC-INH-07 | 跨 host 跳转后写入的 cookie | 属于该 profile，不被公共池看到 |
| AC-INH-08 | 进程默认 `AI_BROWSER_PROFILE=a1`，agent 第一次动手自动开的空白页 | 该页 profile = `a1`（不是 public） |
| AC-INH-09 | 进程默认 `a1` 时显式传 `profile:"public"` | 落在公共池（逃生门有效） |
| AC-INH-10 | 进程默认 `a1`，切到 `a2` 重启同一 agent | **不**收养 `a1` 时代的组；旧组页不被绑定 |

## 4. 契约与错误（AC-API）

| ID | 场景 | 通过标准 |
|---|---|---|
| AC-API-01 | `ui.hello` | 返回 `{ok, group_id, group, profile}`；无默认时 `profile` 缺省 |
| AC-API-02 | `browse_navigate` 收到 `profile` | `{ok:false, error:"profile_not_supported"}`，**tab 的 URL 不变**（不能静默导航） |
| AC-API-03 | 非法名字：空串 / 65 字符 / 含控制字符 | `invalid_profile`，不创建池、不建页 |
| AC-API-04 | 第 17 个不同 profile | `profile_limit`，错误里带当前数量与释放方法 |
| AC-API-05 | `ui.profile_list` | 每项含 `{profile, partition, tabs, cookies, created_at}`；`public` 也在列 |
| AC-API-06 | `ui.profile_delete` 该池还有页 | `{ok:false, error:"profile_in_use", tabs:[...]}`，不删任何东西 |
| AC-API-07 | `ui.profile_delete` 无页 | `{ok:true}`；随后同名重开，cookie/localStorage 均为空 |
| AC-API-08 | 中文名 `账号一` | 正常工作（归一化后可用，partition 用哈希，不进文件路径） |
| AC-API-09 | `Acct-1` 与 `acct-1` | 视为同一个池（大小写归一） |

## 5. 生命周期（AC-LIFE）

| ID | 场景 | 通过标准 |
|---|---|---|
| AC-LIFE-01 | 建 5 个池各 1 页，`ui.quit` 后再启动 | 5 个池的登录态都在；退出总耗时 ≤ 5s |
| AC-LIFE-02 | 删除池后重启 | 逻辑上为空；磁盘目录被尽力清理，失败不阻塞启动 |
| AC-LIFE-03 | 池数量达到上限后继续创建 | 明确报错，不崩、不静默降级到 public |
| AC-LIFE-04 | 关闭池内所有页 | 池仍在（`ui.profile_list` 可见），cookie 仍在 |

## 6. 兼容与回归（AC-REG）

| ID | 判定 |
|---|---|
| AC-REG-01 | 全量 `npm test` 通过，0 失败 |
| AC-REG-02 | 公共 pool 的 partition 默认值仍是 `persist:ai-browser` |
| AC-REG-03 | 不带 profile 的 e2e 全绿（smoke / multiagent / window_open / download / nav） |
| AC-REG-04 | MCP 工具数仍为 18；schema 总字节 ≤ 17,200；单工具 ≤ 4,200 |
| AC-REG-05 | `browse_tabs` 旧调用（不带 profile）行为与 2.8.3 一致 |
| AC-REG-06 | 人的 "+" 开页仍进 human 组、公共池；标签栏对公共页外观零变化 |

## 7. 资源与性能（AC-PERF）

| ID | 判定 |
|---|---|
| AC-PERF-01 | 首次创建新 profile 到可操作 ≤ 1.5s（本地站点） |
| AC-PERF-02 | 5 个池 × 1 页常驻，主进程 RSS 增量 ≤ 400MB（对比同页数公共池） |
| AC-PERF-03 | 16 个池各 1 页时不出现 fd 相关错误、不崩 |
| AC-PERF-04 | 单页 act / get_tree 延迟与公共池相比无数量级差异（p95 ≤ 2×） |

## 8. 可观测性（AC-OBS）

| ID | 判定 |
|---|---|
| AC-OBS-01 | 错误码稳定且可区分：`invalid_profile` / `profile_limit` / `profile_in_use` / `profile_not_supported` |
| AC-OBS-02 | `~/.ai-browser-dev/logs/error.jsonl` 有 profile 创建 / 删除记录（含名字与 partition 尾号，不含 cookie 值） |
| AC-OBS-03 | `ui.profile_list` 能回答"这个页在哪个池、这个池有几个页" |

## 9. 文档（AC-DOC）

| ID | 判定 |
|---|---|
| AC-DOC-01 | `skills/ai-browser/SKILL.md` 有一行 5 账号配方（`browse_tabs {op:"new",profile:"a1"}`） |
| AC-DOC-02 | `references/tabs.md` 有完整章节：同名同池、默认 public、继承规则、关页≠登出、同池不能双账号 |
| AC-DOC-03 | `examples/AGENT_INSTRUCTIONS.md` 同步一句 |
| AC-DOC-04 | `README-CN.md` 有面向人的说明与五条边界 |

## 10. 安全与边界（AC-SEC）

| ID | 判定 |
|---|---|
| AC-SEC-01 | profile 名不参与文件路径（全哈希）；同名永远同池，不因注册表丢失而漂移 |
| AC-SEC-02 | 任何回执 / 列表 / 日志都不返回 cookie 值 |
| AC-SEC-03 | 文档明确写清：不是安全边界、不是 agent 间 ACL、隔离会失去渲染进程共享 |

---

## 11. 验收判定规则

1. **INV 全过** + **AC-ISO / AC-INH / AC-API / AC-LIFE / AC-REG 全过** = P0 通过。
2. AC-PERF 两项以内超标可以接受（记录实测值），但 AC-PERF-03 不允许失败。
3. AC-OBS / AC-DOC 为发布门槛：缺一条不发布，但不阻塞继续开发。
4. 任一条失败必须记录：复现命令、实际输出、期望输出、根因、修复提交。
5. 验收报告落在 `docs/PROFILE-VERIFICATION.md`，含白盒与黑盒两轮结论。

## 12. 判定证据的采集方式

| 类型 | 工具 |
|---|---|
| 隔离 / 共享 / 继承 | 本地 HTTP 服务 + dev 实例 CLI（`/tmp/profile-e2e/`） |
| 契约 / 错误码 | `ai-browser call` 直接调 `ui.*`；MCP 侧用 `browse_*` |
| 回归 | `npm test`、`e2e/*.cjs` |
| 白盒 | 静态检查（`rg`）+ 逐条读 diff + 边界注入（伪造 session、超长名、并发创建） |
| 黑盒 | 多站点穷举脚本，见第 13 节 |
| 资源 | `lsof -p`、`/usr/bin/time`、`ui.server_info` 前后对比 |

## 13. 黑盒穷举清单（必须逐条跑）

1. 两个 profile 各自登录同一站点 → 互不顶号。
2. 同 profile 两页同站点 → 共享登录，一页退出另一页也退出。
3. 公共池 + 一个 profile 同站点 → 三种 cookie 互不干扰。
4. 目标站点 302 跨域 → 身份不丢。
5. 站点用 `target=_blank` 开新页 → 同身份。
6. 站点用 `window.open` 开登录浮层 → 同身份，浮层回传 postMessage 能到 opener。
7. `window.open("")` 占位后导航 → 同身份。
8. 表单 POST 到新窗口 → 同身份。
9. iframe 内登录 → cookie 落在该页的池。
10. 关闭全部页 → 重开仍登录（同 profile）。
11. 删除池 → 重开为未登录。
12. 超过上限 → 明确报错。
13. 中文名 / 大小写 / 前后空格 → 归一化正确。
14. 进程默认 + 显式 public → 逃生门正确。
15. 进程默认切换 + 重启 agent → 不继承旧身份的组。
16. 16 个池各 1 页 → 稳定、可操作。

---

## 14. 无痕组（v1.1 追加）

人的入口是标签栏 "+" 右边那个眼镜图标；agent 的入口是 `ui.new_tab {"private":true}`。
两者落到同一套机制（临时池），所以下面这些判据对两条入口都成立。

| ID | 场景 | 通过标准 |
|---|---|---|
| AC-PRIV-01 | 点一次「+无痕」 | 出现灰色 pill「无痕 N」，页在该组里；回执 `private:true`、`profile` 以 `~` 开头 |
| AC-PRIV-02 | 连点两次 | 两个不同的组、两个不同的临时池；互相读不到 cookie |
| AC-PRIV-03 | 无痕组写 cookie | 公共池、具名池、别的无痕组都读不到 |
| AC-PRIV-04 | 临时池的 partition | 不带 `persist:`（内存 session）；不写 `profiles.json` |
| AC-PRIV-05 | 重启 | 临时池不在 `profile_list` 里（无痕真的没落盘） |
| AC-PRIV-06 | 关掉这组最后一页 | 组从标签栏消失；临时池从池列表消失（session 被释放） |
| AC-PRIV-07 | 连续开多个无痕组（如 30 个） | 全部能开，无数量上限（2026-12-17 起）；不返回 `profile_limit` |
| AC-PRIV-08 | 具名池已满（16）时开无痕组 | **仍然能开**（无痕组不占具名池名额） |
| AC-PRIV-09 | 点击判据 | 只有 `private === true` 才开无痕组；缺省 / 假值 / 字符串 `"true"` 一律按普通开页 |
| AC-PRIV-10 | 失败回执 | 主进程catch后给人提示（`tabbar:notice`），且不抛进 IPC 事件循环 |
| AC-PRIV-11 | 组浮层底部的「＋ 新建一页（同一身份）」 | 竖列表末尾一行 / 宫格末尾一格；点了在**同一组、同一身份**开页（`profile` 与组里其它页相同） |
| AC-PRIV-12 | 正看着无痕组的页时点标签栏 "+" | 新页仍进这个无痕组；看着人的页或 agent 的页时 "+" 行为不变（公共池 / 那个 agent 的组） |
| AC-PRIV-13 | 浮层高度 | 把「＋」那一格算进几何（竖列表 1 页 = 112px，不是 82px）；「＋」不许被面板自己的边界裁掉 |
| AC-PRIV-14 | `ui.new_tab {"group":"…"}` | 组不存在 → `group_not_found`；组满 → `group_full`；`group` 与 `profile` 同时给 → `invalid_params`（都明确报错，不静默落公共池） |
| AC-PRIV-15 | 关掉组里其中一页 | 组与身份都还在（只剩最后一页时才回收组与 session） |
