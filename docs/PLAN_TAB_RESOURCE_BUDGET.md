# 标签资源预算：后台标签的节流与挂载策略（规划 / 待评审）

状态：PLANNED（仅设计，不改代码）
日期：2026-12-17
关联：内存评估实测见本文件 §1；已单独修复的网络服务泄漏见 §6。

## 1. 问题与实测基线

运行实例（29 标签，约 16h）总 footprint **5.88 GB / 23 进程**：

| 项 | 占用 | 性质 |
|---|---:|---|
| 18 个 Renderer | 3.36 GB | 重页面自身为主（单个 200–584 MB） |
| GPU 进程 | 1.68 GB | **其中 IOSurface 1.125 GB**（每标签一份全窗合成表面） |
| 网络服务 | 585 MB | 已定位为无痕分区累积（已修，见 §6） |
| 主进程 | 243 MB | JS heap 仅 30–50 MB；原生分配高水位 |

受控实验（隐藏窗口 1280×800 @2x，独立实例）：

- 基线 1 个 about:blank：230 MB / 7 进程。
- +24 个空白 data 标签：1,140 MB → **每个空标签固定约 38 MB**（renderer 27.6 + GPU surface 8.5 + 主进程少量）。
- 10 个隐藏动画标签：GPU 84 → 222 MB（IOSurface 112 MB + graphics 83 MB），约 19 MB/标签。
- 隐藏标签实测 `visibilityState: "visible"`，rAF 2s 跑 70 帧（~35fps），16ms `setInterval` 2s 跑 129 次 —— **完全未节流**。
- 关闭标签后内存回落（24 个全关回到 ~257 MB）；无 per-tab 泄漏。

## 2. 根因（两个叠加机制 + 一个缺失层）

1. **所有标签视图常驻挂载**（`newTab` 里 `_attachView`；z 序决定可见）。理由：没挂载没有合成表面，`ui.screenshot` 的 surface 档取不到帧。代价：每个标签一份全窗表面，DPR 2 下约 16 MB/份，双缓冲/动画层后 30–40 MB/份。
2. **后台节流被关了两遍**：
   - 全局：`disable-backgrounding-occluded-windows`、`disable-renderer-backgrounding`、`disable-background-timer-throttling`（`index.js`）；
   - 每标签：`setBackgroundThrottling(false)`（`newTab` / `setActive` / `closeTab`）。
   结果：后台页永远按“可见页”运行（动画、轮询、视频、自动保存全速），页面自身也不释放缓存；这是为 agent 操作后台页付的全局代价，但没有范围。
3. **没有后台标签休眠/丢弃**：29 标签 = 18 个 renderer 常驻；Electron 没有 Chrome Memory Saver。这是能力缺口，不是 bug。

### 关键原型证据（2026-12-17 独立 Electron 测试）

| 组合 | 页面状态 | rAF | GPU（10 个标签） |
|---|---|---|---:|
| 默认（不挂载、不设 BT） | hidden | 0 | 62 MB |
| 挂载 + 不设 BT | hidden | 0 | 62 MB |
| 只设 `setBackgroundThrottling(false)`（不挂载、无全局开关） | **visible** | **~60fps** | 73 MB |
| 全局开关 + 挂载（无 BT） | visible | ~60fps | 72 MB |
| 全局开关 + 挂载 + BT=false（= 现状） | visible | ~60fps | 72 MB |

结论：
- **`setBackgroundThrottling(false)` 是主导开关**：单独就能让未挂载、无全局开关的隐藏页变成 visible 并全速跑 rAF。全局三开关对“已经 BT=false 的标签”是重复的。
- **挂载 + 全局开关**也会让隐藏窗口里的页面 visible/全速；**未挂载**时即使有全局开关，页面仍是 hidden/rAF=0。这解释了为什么“全部挂载”会放大表面与功耗。
- 独立测试里，未挂载视图的 `Page.captureScreenshot` 对静态 data 页 73ms 成功、`capturePage` 也返回非空图；但**这与现有代码注释/`e2e/shot_ws.cjs` 的实测相矛盾**（被兄弟视图盖住的静态页 CDP 可能等 20s；隐藏窗口里从没激活过的视图 capturePage 空图）。原因可能是页面类型/窗口状态/是否曾经画过帧。**不能直接据此改生产代码**，必须先做 Phase 0 矩阵实验。

## 3. 必须守住的不变量（改任何一项都不能破）

1. **后台页仍可被 agent 完整操作**：`get_tree` / `evaluate` / `act`（含 CDP 受信输入）/ `screenshot`（含 `fullPage`/`clip`/`webp`）/ `network_list` / `paint_check` 在未激活、窗口隐藏时都可用。
2. **不抢视野、不抢焦点**：agent 操作不改变 `activeTab`、不把窗口拽到前台；`AI_BROWSER_FOCUS=auto` 语义不变。
3. **多 agent / 标签组 / 无痕组 / 身份池语义不变**：每组 8 页上限、组归属、`newTabInGroup`、无痕关最后一页回收、跨组不串身份。
4. **截图语义不变**：`source=surface` / `source=cdp` 的显式选择与回执里的 `source` 字段保持；背景透明不串页（不透明背板 + 白色视图底色）；密码框探测与 dpr 逻辑不变。
5. **页面状态不丢**：不能为了省内存偷偷 reload/discard 页面（至少不在本规划内）。
6. **唯一所有者**：标签的“可见/活跃/节流/挂载”状态只能由 PageManager 一处决定并下发，不在调用点各自 `setBackgroundThrottling`。
7. **零站点特判**；不新增面向排查的 RPC 命令。

## 4. 目标模型：一个“标签活动等级”，一个下发点

由 PageManager 统一维护 `tabActivity`（纯函数策略在 `shared/tab_activity.cjs`，可单测）：

| 等级 | 谁 | 挂载 | 后台节流 | 说明 |
|---|---|---|---|---|
| `visible` | 当前 `activeTab` | 挂载（顶层） | 关（全速） | 人眼前这一页 |
| `working` | 正在被 agent 操作 / 本连接绑定 / 最近 N 秒内有 RPC 命中 | 按 Phase 2 结果决定（初期仍挂载） | 关（全速） | 保证 agent 后台任务不卡 |
| `idle` | 其余后台页（含人的非活动页、闲置 agent 页） | 按 Phase 2 结果决定（目标：不挂载） | 开（Chromium 默认节流） | 省 GPU/CPU，页面按正常浏览器后台行为 |

策略只回答“这一页该是哪个等级”；PageManager 只在一个 `_applyTabActivity(tabId)` 里落地：`setBackgroundThrottling` + `attach/detach`（Phase 2）+ `_emulatePageFocus`（按需）。现有的 4 处 `setBackgroundThrottling(false)` 全部收敛到这里。

**按需唤醒**：`act` / `evaluate` / `get_tree` / `screenshot` / `navigate` 等入口在操作前把目标页标为 `working`（或临时提升），操作完成后按 LRU/时间回落到 `idle`；输入侧已有的 `_inputGate` + `_emulatePageFocus` 继续兜底。`working` 的超时时间可配置（默认建议 60–120s），避免闲置 agent 页永久全速。

## 5. 分阶段实施（每阶段先测试/实验，再改代码；每步可回滚）

### Phase 0 — 能力矩阵 spike（不改产品代码）
用独立 Electron 脚本 + 真实站点/本地页面测：
- 未挂载视图：`Page.captureScreenshot`（普通/`fullPage`/`clip`/`webp`）、`capturePage`、`Page.enable`、CDP 输入、`getTree` 的 preload 路径；页面从未激活 vs 曾激活；静态页 vs 动画页；窗口可见 vs 隐藏。
- 挂载/摘除一次的代价（毫秒、是否闪白、是否重建表面）。
- `capturePage` 是否会给未挂载页创建并保留表面（抓图前后 GPU footprint）。
- 输出一张矩阵表 + 明确结论：**后台截图能否脱离挂载**。这是 Phase 2 的 go/no-go 门。
- 退出标准：矩阵覆盖 `e2e/shot_ws.cjs` 的 S1–S6 场景 + `background`/`input_routing`/`focus` 场景；任何一格失败都要有替代方案（例如后台截图前临时挂载→抓图→摘除）。

### Phase 1 — 收敛节流（低风险，先拿收益）
- 新增 `shared/tab_activity.cjs` 纯策略 + 单测（等级判定、LRU、超时回落、显式提升）。
- PageManager 统一 `_applyTabActivity`；去掉散落的 `setBackgroundThrottling(false)`。
- 实验决定全局三开关去留：先做 A/B（保留全局开关 vs 去掉），跑 `background` / `input_routing` / `focus` / `shot` / `paint` / `multiagent` e2e。若去掉后后台输入仍靠 focus emulation 工作，则删除全局开关（少一层重复机制）。
- 默认策略建议先保守：`visible` + `working`（agent 绑定/最近操作）全速，其余节流；用 `AI_BROWSER_TAB_THROTTLE_POLICY=legacy` 可一键回退。
- 验收：隐藏空闲页 `visibilityState=hidden`、rAF 停/降频；agent 后台操作 e2e 全绿；测试实例 24 静态标签 + 10 动画标签的 GPU/CPU 内存下降有实测数字。

### Phase 2 — 非活动标签不常驻挂载（高收益，高风险，需 Phase 0 通过）
- 若 Phase 0 证明未挂载可截图/操作：窗口 children 只保留 `backdrop + activeTab`；后台页 `detach`；`setActive` 时 attach 新页、detach 旧页。
- 若 Phase 0 证明某些截图必须挂载：仅对“正在截图的后台页”临时 attach → 截图 → detach（带回滚与超时），其余时间不挂载。
- 所有 attach/detach 走 view_layer 现有幂等原语；增加不变量测试：窗口 children 恒等于 `[backdrop?, activeView]`（面板/弹窗等自有视图除外）。
- 验收：29 标签模拟（24 空白 + 5 真实页）GPU IOSurface 从 ~200MB 降到 ≤ 50MB 量级；`shot_ws` 全过（含后台占死主线程的 S5）；`layout`/`flicker`/`paint`/`window_open`/`background` 全过；不闪白。
- 回滚：`AI_BROWSER_ATTACH_POLICY=all` 恢复现状。

### Phase 3 —（可选，不在本轮）空闲标签休眠/丢弃
只有当 Phase 1+2 后内存仍不够才考虑；需要产品决策（丢页面状态、重新加载、agent 任务中断风险）。先不做。

## 6. 关联：已定位并修复的无痕 Session 泄漏（独立于本规划）

- 现象：网络服务进程 585 MB（16h 运行实例）；新实例 30 标签仅 14 MB。
- 根因：每个无痕组 `~private-N` 新建一个 in-memory partition → Electron 按 partition 常驻 Session 直到进程退出；关组 `clearCache/clearStorageData` 后网络服务的分配高水位不回落；`_hookedSessions` 还用强 `Set` 持有全部 Session。
- 快速复现（非 10 小时）：测试实例反复开/关无痕组加载 5MB 可缓存资源，28 次网络服务 7.6 → 34 MB（~0.94 MB/次）；独立 Electron 对照：每次新分区 +0.94 MB/次，复用同一分区恒定 49.4 MB。
- 修复：`SessionPool.acquireEphemeral/releaseEphemeral` 槽位复用（清干净才回池；清理失败作废不复用）；`_hookedSessions` 改 `WeakSet`；PageManager 接入。修复后同一复现 10 次：7.7 → 8.8 MB 后恒定；旧 cookie 不残留。
- 另发现 1（2026-12-17 复核：**不是 bug，不修**）：看门狗每 30s 的 `net.request` 探测让 `process.memoryUsage().rss` 升到 ~250–290 MB 平台，但这是 RSS 记账假象（macOS resident_size 含可回收页）。用 `footprint`/`vmmap` 实测真实物理占用：20k 次探测 112→123 MB、200k 次 132→143 MB（约 +10 MB，已进平台）；同一路径 `net.request` 的 response 消费/销毁、GET/HEAD、session、成功/失败各变体曲线相同，与 JS 堆无关（GC 后 heapUsed 3.7 MB）。看门狗维持现状。另：主进程心跳里的 `rss_mb` 会 195↔370 MB 跳（同一进程），不能当真实内存指标用。
- 另发现 2（2026-12-17 已修）：`PageManager._networkRequestMap` 原是一张全进程表、只增不删（`loadingFinished` 只置 `finished=true`，关页才遍历全表清），长生命周期标签（轮询/SPA）会无界累积。改为按 tab 分表 `tabId -> Map(requestId -> {url, finished})`、每表上限 `NETWORK_REQUEST_INDEX_CAP=500`（超限淘汰最旧**已完成**条目，在途保留）、`loadingFailed` 立即删除、关页 `delete(tabId)` O(1)。`getNetworkBody` 回退路径行为不变。

## 7. 验证与度量口径

- 功能：`npm test` 全绿 + `e2e:all`（至少 shot/background/focus/input_routing/paint/layout/flicker/window_open/multiagent/profile）。
- 资源：测试实例 9244（独立 userData，`AI_BROWSER_START_HIDDEN=1`），脚本化开 24 静态 + 10 动画标签，记录 `footprint` 的 renderer 总和、GPU IOSurface、主进程 RSS；关闭后确认回落。
- 回归红线：任何一项不变量（§3）失败即回退，不在失败状态下合并。
