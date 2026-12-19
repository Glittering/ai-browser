# AI Browser：Docker 效率、Canvas 与低延迟游戏控制执行规划

> **状态：ACTIVE — 按阶段执行**
>
> 规划日期：2026-12-15；执行记录更新至 2026-12-16 13:12 CST  
> 当前执行阶段：D1 — Synology 候选镜像导入/运行验收受阻；ARM64 文件传输与哈希校验已通过，但 DSM HTTP/HTTPS 当前无响应  
> 主原则：先写测试与验收标准，再实现；阶段未验收，不进入下一阶段。  
> 本文是本轮工作的唯一执行主计划。既有 Canvas 设计继续作为其专项设计依据。

## 1. 目标与边界

本规划解决三类问题，但不把它们合并成一个大重构：

1. **Docker：** 降低镜像和构建上下文体积，减少运行时 CPU / 内存开销，简化构建、升级、回滚和日常部署，并保证群晖上的单实例稳定。
2. **低延迟游戏控制：** 弄清楚主播所谓的“毫秒级反应”依靠什么技术路径；在 AI Browser 中验证可复现、可测量的本地快速反馈闭环。
3. **Canvas / 图形应用：** 继续沿用现有图形运行时路线图，先证明真实应用对象模型是否有收益，再决定是否增加单一引擎适配器，不做通用引擎大一统。

### 明确不做

- 不把 Docker 优化变成 Docker 集群、Worker Pool、Scheduler 或 Control Plane 项目。
- 当前部署运营范围仍然是：**一台群晖、一个 Compose 项目、一个 AI Browser 容器、一个持久化数据卷**。
- 不以 Alpine、无头化、移除 VNC、砍字体或任意删除系统包作为默认优化方案。每项都必须有实测收益且不破坏产品能力。
- 不让 LLM 对每一帧图像都进行一次推理；不把远程模型调用放进 30/60 FPS 的逐帧控制回路。
- 不承诺支持所有 Canvas / WebGL / WebGPU / 游戏引擎；不为一个游戏样本创建长期维护几十种适配器的框架。
- 不直接改游戏私有状态、物理对象或坐标来伪造玩家输入。操作仍通过浏览器正常输入通道，并验证实际游戏状态变化。
- 本规划不自动授权修改或重建群晖现有正式容器、数据卷。正式数据必须先备份，测试必须使用独立项目名、端口和临时卷。

## 2. 当前事实基线（规划基线 2026-12-15；本轮验证更新至 2026-12-16）

以下是本轮对 main 工作区的实际检查结果，不把历史报告当作当前运行数据。

### 2.1 Docker 现状

| 项目 | 已观察到的事实 | 结论 / 待验证 |
|---|---|---|
| 工作区 | 开始规划时在 `main`，工作区干净且与 `origin/main` 同步；当前规划和 Docker 实现改动尚未提交 | 本规划从当前主分支开始 |
| Docker CLI | Docker CLI 29.10.2；Compose 5.3.1 | CLI 可用 |
| Docker daemon | Colima hostagent/Lima 状态与 VZ VM 曾不一致；已用 `colima stop --force` + `colima start` 复用原实例恢复；Docker Engine 29.5.2 可连接 | Docker VM 和旧镜像/容器/volume 已恢复；没有删除实例或原数据 |
| Colima 磁盘 | 原 20G root disk 和 60G data disk 文件均保留；启动日志确认重新挂载原 data disk | 原 Docker 容器/镜像/卷仍在；未执行 prune |
| 构建上下文 | 实际构建发送到 Docker daemon 的 context 为 40.92 MB；仓库目录约 962 MB | `.dockerignore` 已排除主机依赖、测试/文档和其他非运行目录；应把 context bytes 固化成构建报告 |
| 根目录发布产物 | 根目录 `dist/` 有 141,129,870 字节的 macOS DMG；现有 AI Browser 镜像创建于 2026-12-13，dist 文件创建于 2026-12-15；旧 `COPY . .` 层仅 2.87 MB | `dist/*` 是合理的未来构建上下文防护，但不是旧镜像 2.48 GB 的已证实成因 |
| 最大镜像层 | `docker history`：KasmVNC/系统依赖层 652,156,928 B；`npm ci` 层 476,246,016 B；后置递归 `chown -R node:node /app` 层 340,418,560 B | 已针对递归 chown 做候选修复；系统依赖和 Electron 生产依赖暂时保留 |
| Docker 环境 | Docker Server 29.5.2 Linux/arm64；Colima 分配 4 CPU / 6 GiB RAM | 本次基线是 Apple Silicon ARM64，不代表 Synology ARM64 4 GiB |
| 镜像大小统计 | 同一 ARM64 daemon 的 `docker image save` tar：旧镜像 743,415,808 B；第一版完整 ARM64 637,334,016 B；排除 `tools/_oneoff/` 后最终候选 604,240,384 B。最终相对旧镜像减少 139,175,424 B（18.72%），相对第一版完整镜像再减少 33,093,632 B（5.19%）；AMD64 `inspect .Size` 为 638,510,905 B | 当前 Docker Server 29.5.2 + containerd image store 下，`docker image inspect .Size` 与 packed/export 内容大小基本一致，但低于 `docker image ls` 的累计镜像大小；不能把它当成本地完整存储占用。最终候选 `inspect .Size` 为 604,215,543 B；`docker image ls` 显示约 2.00 GB（取整）。`system df -v` 当前第一版完整镜像 unique 42.61 MB，排除 one-off 后 unique 5.01 MB（两者共享同一基础层）；不把 shared/unique 直接推广成隔离环境磁盘节省。先前 503,595,403 B 是复用旧 Electron 依赖的控制变量候选镜像，不作为完整构建结果 |
| 镜像存储 | Buildx 后镜像/缓存仍保留供验证；当前 `docker system df -v` 中第一版完整 ARM64 为 2.08 GB（shared 2.033 GB / unique 42.61 MB），排除 `tools/_oneoff/` 的候选为 2.00 GB（shared 1.999 GB / unique 5.01 MB） | 这两者共享同一批底层依赖层，unique 差 37.60 MB 与被排除的 one-off 文件层对应；其他历史镜像 shared/unique 仍受现有引用关系影响。保留完整 ARM64/AMD64 验证标签和构建缓存供 native 验证，不执行全局 prune |
| 运行容器 | `ai-browser`、`worker-a`、`worker-b` 当前均 healthy、`OOMKilled=false`、最近退出码 0；DNS 修复期间 `RestartCount` 从 3 增至 5，修复后约 15 分钟未再增加 | 持久化日志已确认根因为 DNS `ERR_NAME_NOT_RESOLVED` 触发 Electron NetworkService watchdog relaunch，主进程随后正常退出并被 Docker `unless-stopped` 重启；Colima DNS 改为 Mac 当前使用的解析器后，容器内 `getent baidu.com` / Node `dns.lookup` 成功，watchdog 日志无新事件。修复前 RSS 仅作历史值，新的空闲/负载基线仍待测 |
| Docker builder | Mac 宿主 CLI 未安装 Buildx 插件；Colima VM 内置 Buildx 0.34.1 / BuildKit 0.30.0，支持 `linux/arm64` 与 `linux/amd64` | 本轮通过 Colima VM 中的 Buildx 完成完整 ARM64 与 AMD64 镜像构建。此前 legacy builder 的 `--platform=linux/amd64` 实际仍运行 ARM64，已撤销该错误结论；AMD64 QEMU Electron 运行失败，需原生 x86_64 机验证 |
| Colima 运行环境 | Colima VM `/etc/resolv.conf` 原为指向不存在 systemd-resolved stub 的断链；旧 `223.5.5.5` 对 `registry-1.docker.io` 返回 Facebook 网段地址 | 已将 `~/.colima/default/colima.yaml` 的持久 `network.dns` 更新为 Mac 当前正在使用的 `47.251.1.115` / `47.253.62.38`，并同步 VM resolver；Mac 系统 DNS 未改。Colima VM curl 到 Registry `/v2/` 返回预期 401，auth endpoint GET 返回 200 |

历史 Docker 收尾报告和群晖手册仍然有效，作为既有行为和安全边界的参考；其中的旧镜像标签、旧测试数和历史资源数据不得冒充当前 main 的实测结果。

### 2.2 Canvas 现状

- `docs/PLAN_GRAPHICAL_SURFACE_RUNTIME.md` 已定义长期图形运行时方向，当前状态为 PROPOSED / DEFERRED。
- `docs/CANVAS_AGENT_PIPELINE.md` 已定义应用模型、坐标映射、可信输入和独立效果验证。
- 当前基础能力包括 App Model、Canvas 几何、局部捕获、Frame 指纹、输入及效果验证；现有四种图形库的自动化夹具并不等于任意游戏引擎的生产兼容证明。
- 首个候选图形引擎仍是 Cocos Creator，只能先做只读垂直验证；第二种引擎必须重新进行投资决策。

因此，本轮不重新设计一套 Canvas 架构。既有文档是 Canvas 专项唯一设计依据，本规划只规定它与低延迟游戏控制的先后关系。

### 2.3 低延迟游戏控制的技术判断

“主播看起来毫秒级响应”本身不能证明其每次判断都由 GPT 看截图完成。可能存在的路径包括游戏状态/API 直接读取、本地轻量视觉识别、规则控制器、模型只负责较慢的策略决策，或这些路径的组合。没有具体直播实现证据时，不把任何一种当作事实。

公开的 OpenAI Computer Use 文档展示的是模型生成动作、运行时执行动作批次、再按需返回截图的交互模式；集成文档还建议复用持久运行时，并比较任务成功率、耗时、模型轮数和意外状态恢复。这种模式适合通用桌面任务，但不能直接推导出毫秒级逐帧控制能力。

本项目需要验证的架构假设是：

- **慢回路（策略）：** LLM 判断目标、选择策略、处理新局面或不确定情况。
- **快回路（执行）：** 本地控制器在浏览器旁运行，按游戏帧率或事件节奏读取最新观测、执行有限动作、及时释放按键并检查状态。
- **观测优先级：** 已验证的结构化状态 / 对象模型优先；否则使用本地轻量视觉处理；只有需要语义判断时才把代表性帧交给 LLM。
- **数据流：** 快回路在本机消化连续帧，不向远端 LLM 逐帧发送完整截图；丢弃过期帧，只处理最新状态。
- **真实性：** 输入派发回执、画面变化和游戏状态成功是三个不同证据层级，必须分别记录。

技术参考：
- OpenAI Computer Use：<https://developers.openai.com/api/docs/guides/tools-computer-use>
- Computer Use 集成与截图捕获：<https://developers.openai.com/api/docs/guides/tools-computer-use-integration>
- Agents API Computer Use：<https://developers.openai.com/api/docs/guides/agents-api/tools/computer-use>

这些资料用于理解通用计算机控制的模型/运行时边界，不代表主播实际采用了相同实现。

## 3. 执行纪律：测试先行与反漂移

### 3.1 每个任务的固定顺序

任何一个实现任务必须依次经过：

1. **问题证据：** 指明文件、代码路径、日志、性能数据或可复现行为；不能只写“感觉慢/占用高”。
2. **测试用例：** 先新增或明确自动化测试、夹具和失败断言。测试必须针对行为或可测量指标，不只验证代码字符串。
3. **验收标准：** 在实现前确定输入、预期输出、性能指标、允许误差和失败条件。
4. **红灯验证：** 新测试在未修复的基线上按预期失败；若测试无法区分旧行为和新行为，应先修测试。
5. **最小实现：** 只改解决该问题所需的最小范围，不顺手扩大架构。
6. **绿灯验证：** 新测试通过，相关专项测试通过，再跑完整回归。
7. **实际环境验收：** 涉及 Docker、远程桌面、游戏或真实站点时，必须补相应运行态验证，不能用单测代替。
8. **记录结果：** 更新本文件的阶段状态、数据、结论、遗留问题和下一步。

### 3.2 阶段状态

每个任务只允许以下状态：

- `PLANNED`：尚未开始。
- `TESTS_DEFINED`：测试和验收标准已经明确。
- `RED_CONFIRMED`：新测试已证明当前实现存在该缺口。
- `IMPLEMENTING`：正在做最小实现。
- `VERIFYING`：专项、回归和真实环境验收中。
- `DONE`：全部验收通过并记录证据。
- `BLOCKED`：存在明确外部依赖或无法建立可信证据；必须记录原因，不能把它写成完成。

只有全部子任务 DONE，阶段才能 DONE。未完成阶段不能因为“主要功能能跑”而提前关闭。

### 3.3 允许调整规划的唯一条件

只有出现以下情况才可调整：

- 发现原计划建立在错误事实之上；
- 出现安全、数据完整性或不可逆风险；
- 新证据证明原方案不可行，或成本明显高于收益；
- 测试暴露出原架构存在更根本的问题，继续按原计划会扩大缺陷。

调整必须先写入“规划变更记录”，包含：新证据、原假设为何失效、影响范围、备选方案、测试变化、是否改变验收标准。不能在实现途中静默换方向，也不能仅因新想法有趣而增加范围。

## 4. 总体顺序

| 顺序 | 阶段 | 目标 | 状态 |
|---:|---|---|---|
| 0 | D0 Docker 基线和测试体系 | 建立体积、资源、启动、功能基线；补足可测性 | ACTIVE（Colima ARM64 基线已重复测量；Synology DS124/4 GiB 身份已从 DSM 读取，候选归档已在 NAS 重组并校验，但镜像未导入、NAS 运行态未测。13:11 CST 端口仍可连接而 DSM HTTP/HTTPS 不返回响应） |
| 1 | D1 Docker 构建上下文与镜像体积 | 先排除无关构建文件，再验证镜像确实缩小 | VERIFYING / NAS BLOCKED（ARM64 本机 Buildx 与隔离 Compose 验收通过；候选 Docker Archive 已传到 NAS 且 NAS-side SHA-256 通过，但 DSM 导入回调卡住，映像数未增加、无 Add Image 事件；DSM HTTP/HTTPS 无响应。Native AMD64 按用户指示 DEFERRED BY USER / NOT TESTED，不记 PASS） |
| 2 | D2 Docker 运行依赖精简 | 用依赖证据减少不必要系统包和运行负担 | PLANNED |
| 3 | D3 Docker 运行资源优化 | 分解 Electron/Chromium、X11、KasmVNC、MCP 的资源消耗 | PLANNED |
| 4 | D4 部署、升级、回滚与数据安全 | 让单实例部署流程可重复、可恢复 | PLANNED |
| 5 | G0 游戏控制研究和指标定义 | 把“毫秒级”拆成可以测量的延迟阶段 | PLANNED |
| 6 | G1 低延迟控制测试台 | 建立确定性游戏夹具和观测/输入计时 | PLANNED |
| 7 | G2 本地快回路 + LLM 慢回路 | 验证混合控制，不让 LLM 逐帧阻塞 | PLANNED |
| 8 | G3 真实游戏验证 | 在一个授权样本上比较视觉和结构化路径 | PLANNED |
| 9 | C1 Cocos 只读适配（条件启动） | 只有 G3 证明结构化状态确有收益时才启动 | DEFERRED |
| 10 | C2 第二种引擎评估（条件启动） | 需要独立需求、样本、测试和投资决策 | NOT AUTHORIZED |

严格按顺序执行。D0–D4 优先解决当前 Docker 问题；游戏研究不与 Docker 大规模改造并行。Canvas 适配不会成为 Docker 的前置工作。

## 5. Docker 阶段：先轻量、后运行时

### D0 — Docker 基线和测试体系（当前阶段）

**目的：** 不改生产镜像，先能解释“包大、占资源、部署麻烦”分别发生在哪里。

**测试先行任务：**

- D0-T1：补充 Docker 构建上下文契约测试，检查根目录生成产物、测试资料、凭据和非运行资产是否进入构建上下文；明确 root-level 目录规则，避免误伤依赖包内部的 `dist/`。
- D0-T2：定义镜像体积报告测试：记录最终镜像总大小、各层大小、生产 Node 依赖数、系统包清单和构建上下文字节数。
- D0-T3：定义运行时基准测试：容器从启动到 healthy 的时间、idle CPU/RSS、典型网页负载、Canvas/游戏负载下的 CPU/RSS、`/dev/shm` 使用量、重启次数。
- D0-T4：定义功能基准：Viewer 登录与桌面显示、MCP initialize / tools/list / 浏览操作、内部控制端口不对外发布、凭据与 CA 在重启后保持不变、/data 卷不丢失。
- D0-T5：分别记录 Apple Silicon ARM64/Colima、Synology ARM64 4 GB、Linux AMD64 的可测状态；不允许用 M4 的资源数据代替 NAS 结果。

**基线命令/数据：**

- Dockerfile、Compose、入口脚本、依赖树和 `docker history`。
- 使用当前可用的 Docker builder 记录 context / build 时间、builder 类型和层历史；Buildx 插件安装位置必须查清。当前 Mac 宿主 Docker CLI 没有插件，但 Colima VM 内有 Buildx，应通过实际承载 daemon 的 VM 调用。
- `docker image inspect` 的镜像大小与架构。
- `docker stats` 和容器内进程 RSS/CPU 的空闲、加载、游戏三组数据。
- 固定测试页面和固定操作序列，记录启动、截图、操作和恢复时间。

**验收标准：**

- 有一份可复查的基线报告，明确区分上下文体积、镜像压缩/解压体积、运行态 RSS、CPU、共享内存和启动时间。
- 至少完成 ARM64 的可重复测量；目标 NAS 的真实结果单独标注，未测不得写 PASS。
- Docker 运行测试只使用临时 Compose 项目、临时端口和临时卷，不触碰正式数据卷。
- 测试可再次运行，结果包含时间戳、架构、镜像 ID 和运行配置。
- 若 daemon 尚不可用，D0 保持 BLOCKED 于运行态基线；不得编造镜像和资源数据。实际可用时，基线必须注明主机架构、CPU/RAM、同时运行的容器数和测试负载。

**当前已完成的子项：**

- Docker 专项测试：部署契约 8/8 + Multi-Worker 5/5 + 构建上下文/所有权 8/8 = **21/21 PASS**。
- ARM64 镜像运行资产清单：347 个已安装 Debian packages；生产 Node 依赖树 105 个 package 目录（不含 `/app` 根），3 个直接 production dependencies，4 个 `devDependencies` 声明键（未安装在 production image）。完整版本清单/依赖树快照见 `docs/evidence/docker-baseline-arm64-20261216/`。
- `AI_BROWSER_PUBLIC_HOST=127.0.0.1 docker compose config --quiet` PASS。
- 全量 `npm test`：**131 个测试文件 / 2,352 项 PASS**。
- 完整 ARM64 镜像 `ai-browser:d1-arm64-full-20261216`（`sha256:c417a6dae0fa…`，`linux/arm64`，packed `inspect .Size` 637,309,600 B，24 层）已在独立 Compose 项目中真实启动，首次达到 `healthy`、RestartCount=0、OOMKilled=false。Viewer 已认证访问返回 200、未认证返回 401；MCP `initialize` / `tools/list` 返回 200、列出 18 个工具；浏览器导航到 `example.com`、等待 URL、读取页面树均通过。
- 重启与容器重建持久性：在独立新卷 `ai-browser-d0-repeat_ai-browser-data` 上，手动 `docker restart` 到 healthy 约 5 秒；两次删除并重建容器（保留命名卷）也分别约 5 秒到 healthy，计时使用同一 Mac shell 的 UTC epoch 秒 + 1 秒轮询，误差约 ±1 秒。容器每次 `healthy`、RestartCount=0、OOMKilled=false。MCP token、Viewer 管理 token、Viewer 密码、KasmVNC 密码、CA 证书和 CA 私钥共 6 个持久文件哈希完全不变；测试 marker 在容器删除/重建后哈希不变。`server.crt` / `server.key` 每次启动会重新生成，这是 `docker/generate-certs.sh` 的明确行为；新 server cert 由持久 CA 签发，`openssl verify` 通过。重建后 Viewer 认证 200 / 未认证 401，MCP initialize / tools/list 200 / 未认证 401、18 个工具。首次空卷冷启动旧样本约 65.2 秒，单次值与有卷重建的 5 秒不是同一条件，不合并成一个指标。
- 初始完整 ARM64 容器在清理旧候选容器后，30 秒空闲样本 RSS 302.3–303.5 MiB、CPU 1.14–2.31%、PIDs 119；`/dev/shm` 使用 0 / 2 GiB。该数据来自 Apple Silicon/Colima 4 CPU / 6 GiB，同期原主实例约 306 MiB、两个 Worker 约 350 MiB；不能替代 Synology 4 GiB NAS。
- 可重复空闲基线：在新独立卷容器中，启动初期 RSS 曾短暂约 372 MiB，约 40 秒后回落；连续约 60 秒的 6 个稳定样本 RSS 315.3–316.4 MiB、CPU 0.88–1.62%、PIDs 123。cgroup `memory.current` 343.1–344.2 MB，`anon` 285.7–287.0 MB，`file` 36.1 MB；`/dev/shm` 0 / 2 GiB。该 idle 条件保留应用启动自动打开的默认百度首页（group=`human`），并非零标签页状态。
- 单页网页负载与关闭回收（独立新卷容器）：一个 Agent 标签导航 `https://example.com/` 并读取交互树后，样本 RSS 373.6 MiB、CPU 1.84%、PIDs 140，cgroup `anon` 330.8 MB（较 idle 平台约 +44 MB）。关闭 Agent 标签、保留默认百度页后，60 秒内 RSS 稳定在 333.7–334.0 MiB、PIDs 127、`anon` 294.1–294.7 MB；仍比 idle 平台高约 18 MiB RSS / 8 MiB anon。标签列表确认仅剩默认百度标签，进程表仍有 Chromium renderer 存活。这个单次实验只证明关闭后的回收滞后，不足以判定泄漏。
- 同一完整 ARM64 验证容器的三轮受控网页开关：每轮创建一个 Agent tab，导航 `example.com`、读取交互树，8 秒活动后关闭；活动 RSS 分别 391.1 / 394.5 / 398.7 MiB，PIDs 每轮 145；关闭后约 20 / 25 / 30 秒 RSS 354.9 / 359.0 / 362.3 MiB，PIDs 每轮恢复到 132。第三轮关闭 60 秒后 RSS 362.5 MiB。三轮后静置约 1 分钟，RSS 363.0–363.8 MiB、PIDs 132、renderer 进程固定 4 个（client-id 4/5/6/7），未随 tab 循环增加。关闭后的 cgroup `anon` 从首轮 331.26 MB 到第三轮 332.01 MB（总增约 0.72 MB），`file` 从 36.71 MB 到 43.91 MB（增约 7.2 MB）；其后静置的 `anon` 约 333.59 MB、`file` 约 44.02 MB。观察到的逐轮 RSS 上升主要伴随 file cache 增长，匿名内存和 renderer 数量变化很小；这不支持“每开关一次就新增 renderer/持续泄漏”的假设，但样本只有 3 轮，不足以证明完全无泄漏。
- 同一 Canvas 动画页面的前后台对照：后台标签页 3.402 秒采到 13 帧（约 3.8 FPS）；通过 `browse_tabs switch` 置前后，`document.visibilityState=visible`、`document.hasFocus()=true`，3.016 秒采到 182 帧（约 60.3 FPS）。`browse_capabilities` 识别 1 个 1280×720 顶层 Canvas。初步证据表明后台标签页节流是重要混杂因素；后续帧率基准必须固定前台/焦点状态。这是合成 Canvas 测试，不等于真实游戏引擎运行验收。
- 4399 页面运行负载采样：打开页面期间容器一次样本 RSS 638.3 MiB / CPU 9.55% / 170 PIDs；关闭 4399 标签 40 秒后的样本 RSS 391.9–396.2 MiB / CPU 1.14–6.16% / 144 PIDs。继续关闭合成 Canvas 测试标签后，RSS 353.8–354.1 MiB / CPU 1.14–6.31% / 132 PIDs；MCP `browse_tabs list` 确认只剩一个 group=`human` 的百度标签。单次负载序列，未证明 renderer 泄漏：仍需把 renderer-client-id 与实际 WebContents/子 Frame 对应，并在固定页面组、固定等待时间下重复采样。不要把 638 MiB 当作稳定峰值，也不要把 354 MiB 当作完全无标签基线。
- AMD64 完整镜像已由 Buildx 构建，`image inspect` 明确为 `linux/amd64`、packed `inspect .Size` 638,510,905 B、24 层；容器内 `dpkg=amd64`、Node `x64`、Electron ELF machine=62、`chrome-sandbox` root:root / 4755，架构与文件权限检查通过。但在 ARM64 Colima 的 QEMU 下，Electron 即使 headless 探测也 `Segmentation fault`，桌面启动失败；这只证明 QEMU 运行路径失败，不证明原生 AMD64 运行失败。原生 x86_64 环境尚未验证。
- ARM64 完整构建使用临时 Dockerfile，仅替换网络下载源（APT USTC、Kasm 官方 S3 固定提交资产、Electron mirror）；APT 签名仍校验，KasmVNC 原 SHA256 未变，Node/Electron/Kasm 版本、依赖清单、COPY 和权限步骤与生产 Dockerfile 相同。生产 Dockerfile 的 Buildx `--check` 无警告；生产 Dockerfile 本身未被写入固定镜像源配置。
- Colima hostagent/Lima 管理状态与 VZ VM 曾不一致；执行 `colima stop --force` 清理 stale PID/socket 后，`colima start` 复用了已有实例并重新挂载 data disk，Docker API 与 SSH 恢复正常。
- Colima DNS 根因已由日志和解析对照确认：VM `/etc/resolv.conf` 是断链 symlink，`systemd-resolved` 不存在；原 `223.5.5.5` 对 Docker Hub 域名返回 Facebook 网段地址，导致 Chromium `ERR_NAME_NOT_RESOLVED` 和 watchdog 每约 120 秒 relaunch。已将 `~/.colima/default/colima.yaml` 与运行 VM 的 resolver 改为当前 Mac DNS `47.251.1.115` / `47.253.62.38`；原有三个容器约 15 分钟未新增 watchdog 事件或 RestartCount，Registry `/v2/` 返回 401、auth token GET 返回 200。
- 曾有一次未设置 `LIMA_HOME` 的 `limactl list` 查询默认 `~/.lima`，其 `No instance found` 与 Colima VM 无关；该误判已纠正，不作为数据丢失证据。
- Colima 原 20G root disk 和 60G data disk 文件已由成功启动验证可重新使用；旧 Docker 镜像、容器和卷均恢复可见。VM 原 `/etc/resolv.conf` 是指向不存在 `/run/systemd/resolve/stub-resolv.conf` 的断链，且 `systemd-resolved` 未安装/运行；随后确认旧配置 `223.5.5.5` 会把 Docker Hub 域名解析到错误地址，已将持久配置及运行时 resolver 改为 Mac 当前正在使用的 `47.251.1.115` / `47.253.62.38`。Mac 主机 DNS 未修改。
- 恢复时仅执行过 `colima stop --force` 和 `colima start`；没有执行 `colima delete`、全局 `docker system prune` 或原有 volume 删除。本轮已精确删除旧 ARM64 控制变量候选和 AMD64/旧 ARM64 临时验证 Compose 项目及它们各自的数据卷；保留完整 ARM64 验证项目及其独立卷以继续观测，保留所有正式实例、Worker 卷和历史 NAS 数据卷。

**阶段退出条件：** 基线报告和新增测试全部通过；ARM64 / NAS 的运行态基线、Viewer/MCP 功能基线和固定负载数据齐备；正式容器和数据卷边界明确。当前 Mac/Colima 初步测量不替代 NAS 验收。

### D1 — 构建上下文与镜像体积

**已验证的根因方向：** 根目录 `dist/*` 应从未来构建上下文排除，实际首次构建 context 已从 Docker daemon 的观察值确认为 40.92 MB；但旧镜像创建早于 `dist/`，且其 `COPY . .` 层只有约 2.87 MB，因此这不是现有 2.48 GB 镜像的原因。当前主要优化目标改为历史中可直接观察到的 340,418,560 B 递归 `chown -R node:node /app` 后置层。

**测试先行：**

- `tests/test_docker_build_context.js` 当前 9 项：5 项根目录构建上下文 / 运行文件规则，4 项所有权与 Electron sandbox 约束。新增规则只排除 `tools/_oneoff/`，并显式测试保留 `tools/coverage_probe.cjs`。
- 第一轮所有权 RED：原 Dockerfile 7 项中 3 项失败，覆盖 `/app` 所有权、递归 chown、大体积层及 sandbox 权限语义。
- 初版实现进入真实 Compose 后暴露 `/data` 根挂载点仍为 root 的错误，入口无法创建 `/data/auth`。先新增 `/data` 根目录 owner 测试并确认 RED，再把 `/data` 本身加入 `install -d -o node -g node`；随后 8/8 PASS，独立容器 healthcheck 通过。
- 实现：在 node 用户下安装生产依赖；package、应用和 docker 资源 `COPY --chown=node:node`；只在 root 阶段对 Electron `chrome-sandbox` 设为 root:root / 4755，再回到 node。没有递归 chown `/app`。
- Docker 专项合计 22/22 PASS；全量 `npm test` 131 文件 / 2,353 项 PASS；Compose 配置解析及 `git diff --check` PASS。
- Build context：此前 legacy builder 实测 40.92 MB；第一版 BuildKit `source.local` 约 42.7 MB；新增精确规则 `tools/_oneoff/` 后，同一 Buildx daemon 的 `source.local` 为 3.838 MB，减少约 38.862 MB（91.01%）。本次 BuildKit 增量传输日志只显示 63.11 KB（命中已有缓存，不能误写成总 context）；真实 `COPY . .` 层从 42.5 MB 降到 3.61 MB（减少约 91.51%）。Mac 宿主 CLI 没有 Buildx 插件，但 Colima VM 内有 Buildx 0.34.1 / BuildKit 0.30.0，支持 ARM64 与 AMD64。生产 Dockerfile 的 `buildx --check` 无警告。
- 完整构建使用临时 Dockerfile，唯一差异是外部下载端点：APT URI 指向 USTC；KasmVNC v1.5.2 下载改为 Kasm 官方 S3 中由标签解析到的固定提交资产；Electron 下载使用 `cdn.npmmirror.com`。APT Release/Packages 签名仍校验，KasmVNC 原架构 SHA256 不变；依赖列表、Node/Electron/Kasm 版本、COPY 和权限步骤未改。生产 Dockerfile 未写入这些镜像源覆盖。
- 完整 ARM64 镜像与 one-off 过滤候选：旧镜像 `docker image save` tar 743,415,808 B；第一版完整镜像 637,334,016 B；最终 `ai-browser:d1-arm64-context-filtered-20261216` 为 604,240,384 B，最终相对旧镜像减少 139,175,424 B（18.72%），相对第一版再减少 33,093,632 B（5.19%）。最终候选 `inspect .Size` 604,215,543 B，24 层；旧版 743,397,626 B，第一版 637,309,600 B，AMD64 `inspect .Size` 638,510,905 B。当前 Docker Server 29.5.2 使用 containerd image store，`inspect .Size` 只是 packed 内容口径，不包括完整 unpacked snapshot；`docker image ls` 当前显示旧镜像 2.48 GB、第一版 2.08 GB、最终候选 2.00 GB（取整）。旧 503,595,403 B / 32.3% 数据来自复用 Electron 依赖的控制变量试验，不代表完整构建。
- 第一版完整 ARM64 Compose 实例首次启动即 healthy、RestartCount=0、OOMKilled=false；Viewer 认证 200 / 未认证 401；MCP initialize / tools/list 200、18 个工具；浏览器 navigate / wait / tree 成功。`/app` 与 `/data` 归 node，Electron sandbox 为 root:root / 4755。隔离实例的 Viewer 6080 与 MCP 9233 仅绑定宿主 `127.0.0.1`，内部 CDP/control 9223 未发布到宿主。
- 排除 one-off 文件后的最终候选镜像：Buildx ARM64 20 步构建完成，`COPY . .` 层由 42.5 MB 降为 3.61 MB；`tools/_oneoff/` 不在 `/app`，`tools/coverage_probe.cjs`、`src/main/index.js`、Docker 入口和所有运行目录仍在。独立 Compose 项目首次启动约 5 秒达到 healthy，RestartCount=0 / OOMKilled=false；Viewer 认证 200 / 未认证 401；MCP initialize / tools/list 200、18 工具 / 未认证 401；`browse_navigate` 后等待 URL，再 `browse_get_tree` 读到 `Example Domain`，DOM tree source=`complete`、`read_ok=true`。测试 tab 已关闭，仅保留默认 human 百度页。`/app`、`/data` uid=1000，Electron sandbox root:root / 4755，端口只绑定宿主 `127.0.0.1`，9223 未发布。
- Viewer 桌面后端：容器内 `Xvnc :1` 进程正常；`xwininfo` / `xdpyinfo` 确认 X display 为 1600×1000、24-bit，root window 中存在实际 Electron 窗口，Baidu 页面窗口为 1280×800；Viewer HTTPS Basic Auth 认证返回 200。镜像容器未安装 `xwd`，本轮未获取像素截图；远程 Viewer WebSocket framebuffer 仍未单独做客户端端到端验收。重启后 Viewer/MCP 认证仍正常，MCP token、Viewer 密码、CA 证书哈希不变；重启后约 5.13 秒通过首个新健康检查。
- 已精确删除旧 ARM64 控制变量 Compose、AMD64 QEMU 验证 Compose 及两者各自的临时 volume；本轮完整 ARM64 验证项目及其独立数据卷保留供继续测量。未执行全局 prune；历史镜像、正式容器、Worker 卷和 `ai-browser-element-pipeline` 工作区卷均保留。Buildx cache 仍待精确清理。
- `.dockerignore` 的 `dist/*` 与 `tools/_oneoff/` 都是构建上下文边界防护。旧镜像创建早于根目录 dist，旧 `COPY . .` 层只有约 2.87 MB，`dist/*` 不是主要瘦身原因；新版本构建时最大的无关内容明确是 `tools/_oneoff/`，此次排除后 `COPY . .` 从 42.5 MB 降至 3.61 MB。
- **D1 尚未 DONE：** ARM64 完整镜像与本机隔离 Compose 功能验收已通过。Synology DS124（4 GiB）硬件身份和归档完整性已验证，但候选镜像未能导入 DSM Docker daemon，也没有 NAS 候选容器运行证据；DSM TCP 端口可达但 HTTP 5000 / HTTPS 5001 无响应，详见 docs/evidence/synology-d1-arm64-20261216/README.md。Native AMD64 原生运行测试按用户指示暂缓，状态为 DEFERRED BY USER / NOT TESTED，不得写 PASS。

**仍需完成的验证：**

- Native AMD64 runner：用户明确要求暂缓原生 x86_64 Linux 测试，记录为 DEFERRED BY USER / NOT TESTED。已构建的 linux/amd64 镜像与架构检查结果保留；ARM64 Colima/QEMU Electron 崩溃不代表原生 AMD64 不支持，也不构成 PASS。
- D0 固定负载与资源基线：普通网页的 ARM64 MCP 浏览操作已通过；固定确定性游戏夹具、长时间空闲/峰值测量、游戏帧率/输入延迟和 NAS 4 GB 候选容器结果仍待完成。NAS 文件传输校验不能替代真实候选容器运行验收。
- 已解释并修正 `docker image ls` / `docker image inspect .Size` 的口径差异；今后分别记录 packed/export tar 字节、镜像累计大小与 `system df -v` shared/unique，不把它们混为一个“磁盘节省”指标。
- 完成固定网页/游戏负载的 RSS、CPU、`/dev/shm`、帧率/输入延迟测量；Synology ARM64 4 GB 必须独立测量。目前只完成 `example.com` 的页面导航/页面树读取，不能据此宣称完成游戏负载验收。
- Colima DNS 修复后原有三个服务的 watchdog/restart 事件已稳定；后续持续监控并在基线报告中写清采样时长、容器 RestartCount 和日志时间戳。
- 梳理历史无标签 image 的 tag/container/回滚 lineage；不得直接删除 12 月 13 日历史镜像。

**当前实现边界：**

- 保留精确的根目录 `dist/*` ignore；不做通配扩大。
- 增加精确的 `tools/_oneoff/` ignore：该目录约 37 MB，内容是一次性探针/Logo 设计素材；运行时源码无模块加载依赖，仍保留 `tools/coverage_probe.cjs`，不忽略整个 `tools/`。
- 通过 node ownership / `COPY --chown` 消除递归修改整个 `/app` 的后置层。
- 保留 Node 22 Bookworm slim、KasmVNC 1.5.2 及架构 SHA256 校验，保留全部系统依赖和字体。
- 不顺手重写 COPY 清单或改成多阶段构建；只有构建与运行测试证明需要时才单独立项。

**验收标准：**

- Linux ARM64 镜像在原生 ARM64 上构建和启动；Linux AMD64 镜像在原生 x86_64 上构建和启动。QEMU 下的模拟运行不能替代原生架构验收。
- Viewer、MCP、Electron 启动与关键能力无回归。
- 构建上下文不再包含 macOS DMG / macOS 应用包。
- 镜像层报告证明无关文件未再进入最终镜像。
- 构建上下文和镜像大小相对 D0 基线有明确下降；若镜像大小未明显下降，必须说明压缩层和实际字节归属，不把“文件已忽略”夸大成“镜像已大幅变小”。

### D2 — 运行依赖精简

**测试先行：**

- 新增运行时依赖清单和启动 smoke test。
- 对 Electron/Chromium、KasmVNC、X11、Openbox、字体、TLS、桌面输入依赖分别建立必需性证据。
- 使用 `ldd` / ELF 动态依赖、实际进程启动和功能测试，证明删掉某系统包不会在启动或特定功能时才崩溃。
- 覆盖中文字体、Emoji、IME、剪贴板、键盘和鼠标输入、Viewer TLS、MCP HTTPS。

**实现限制：**

- 不迁移 Alpine；Electron/Chromium 的 glibc 和图形依赖必须有兼容证据。
- 不删中文/Emoji 字体，不因体积小而牺牲中文渲染。
- 不删除 `xdotool`、Openbox、D-Bus、证书或 KasmVNC 组件，除非有运行态替代和测试。
- 多阶段构建只在能减少最终层体积、且不会重复复制 Electron runtime 的情况下采用。

**验收标准：**

- 精简前后同一组 ARM64 / AMD64 smoke 和端到端测试通过。
- 运行依赖审计 0 个缺失动态库；Viewer/MCP/输入/字体/证书均通过。
- 镜像体积有可测量下降；启动时间、CPU、RSS 和 Viewer 体验没有超出基线噪声的退化。
- 若某组件无法删除，记录其实际职责和占用，不反复尝试同一无效优化。

### D3 — 运行资源优化

**测试先行：**

- 固定三个负载场景：空闲桌面、普通多标签网页、Canvas/游戏页面。
- 每个场景多轮测量容器 RSS、CPU、/dev/shm、进程数、页面操作 p50/p95 延迟及画面帧率/卡顿。
- 分别采集 Electron 主进程、Renderer、GPU/utility、X server、KasmVNC、Openbox 和 MCP 进程。
- 测试容器重启、页面卡死或 Renderer 重建后的资源回收情况。

**优化顺序：**

1. 先定位最大内存和 CPU 消耗进程。
2. 再验证分辨率、帧率、后台节流、无界缓存或重复进程是否是主要贡献者。
3. 然后才考虑 Compose CPU / memory limit、`shm_size`、软件渲染参数或可选 headless 模式。
4. 有 GUI Viewer 的使用场景必须保留；headless 只能作为经过测量的可选模式，不能替代当前部署默认模式。

**验收标准：**

- 优化前后使用完全相同的主机、镜像负载、测试页面和操作序列。
- 关键任务成功率不下降；输入延迟和视觉流畅度不恶化。
- RSS / CPU 至少一个主要目标指标有超出测量噪声的稳定改善；没有改善的参数不保留。
- 不出现 OOM、Renderer crash、Chromium shared-memory 错误、VNC 断连或浏览器资料损坏。
- NAS 4 GB RAM 的峰值与余量必须单独验收，不能只看 M4 主机。

### D4 — 部署、升级、回滚和数据安全

**测试先行：**

- Compose 配置缺少必要环境变量时应清楚失败；错误端口和重复项目要在启动前发现。
- 用全新临时卷做首次启动、自动凭据初始化和健康检查测试。
- 用同一临时卷做容器重建、镜像升级、回滚，验证 Viewer 密码、MCP Token、CA、Profile 和 Cookie 持久化。
- 模拟启动失败、healthcheck 失败、镜像架构不匹配、证书重建和端口冲突。
- 备份/恢复必须做真实演练，而不只是测试文档中存在命令。

**实现候选：**

- 收敛为一个清晰的构建/导出/校验/部署入口，保留当前单实例 Compose 运营模式。
- 生成镜像 SHA256、架构和版本元数据；升级前自动检查配置并要求有效备份。
- 提供明确的回滚步骤；升级不改项目名、不新建空数据卷、不轮换用户凭据。
- NAS 只负责运行，不负责在 4 GB RAM 上现场构建大型镜像。

**验收标准：**

- 一个全新临时实例可按操作手册完整部署。
- 使用已有临时数据卷升级/回滚后，Profile、Token、CA 和用户数据不丢失。
- 故障可以回滚到上一个镜像，且正式数据卷不被脚本清理。
- 不使用 `docker compose down -v` 或任何无备份数据卷删除操作。
- Synology 正式实例只有在独立测试实例全套验收、正式数据备份核验后才允许更新；上线后完成 Viewer 和真实 MCP 客户端验收。

## 6. 游戏控制阶段：验证真正的低延迟路径

### G0 — 研究现有技术与定义延迟

**要回答的问题：**

- 主播展示的是模型实时逐帧控制，还是 LLM 间歇性决策 + 本地控制器？
- 他们的输入是否来自游戏 API / 结构化状态 / 内存状态，还是图像识别？
- 截图采集、压缩、传输、视觉推理、动作生成、CDP 输入和游戏状态更新分别耗时多少？
- 直播画面上的动作反馈是否等于模型做出决定的真实耗时？是否存在动作批处理、预测、预设策略或延迟隐藏？

**测试先行：** 在任何实现前定义延迟埋点事件和日志字段，至少包括：

`frame_timestamp → capture_start/end → observe_start/end → decision_start/end → input_dispatch → effect_observed`

记录 p50 / p95 / p99、帧龄（frame age）、丢帧率、输入丢失/重复率、成功率、CPU/RSS 和 LLM 调用次数。把模型推理时延与本地控制时延分开统计。

**验收标准：**

- 形成一份基于可验证公开资料的技术路径分析；未知内容明确标为未知。
- 形成延迟分解表和可运行埋点规范。
- 不再用“毫秒级”作为未经定义的整体指标。

### G1 — 确定性游戏控制测试台

**测试先行：**

- 创建一个本地确定性 2D 游戏夹具，包含移动、跳跃、障碍物、目标和可读的成功/失败状态。
- 覆盖画面帧率变化、窗口尺寸变化、游戏暂停/恢复、键盘按住/释放、输入被中断、过期观测和控制器取消。
- 覆盖帧时间戳单调、旧帧不会覆盖新帧、动作序列不会乱序、异常退出会释放所有按键。
- 测试成功不能只靠动作派发回执，必须由夹具游戏状态确认。

**验收标准：**

- 可重复启动和重置同一局面。
- 同一组动作可自动复现，结果可机器断言。
- 延迟数据从采集到效果确认完整，至少可以拆分本地链路各阶段。
- 失败场景能稳定重现，避免只在 4399 真实页面上“凭感觉”试。

### G2 — 本地快回路与 LLM 慢回路

**待验证的设计：**

- LLM 负责理解任务、制定或修改策略，不负责每一帧的低层按键时序。
- 本地控制器接收目标和约束，在本地读取最新观测并短周期执行动作。
- 观测路径按可信度优先：可用的结构化应用状态 → 本地轻量视觉识别 → 必要时才调用视觉模型。
- 快回路只处理最新帧；积压帧丢弃，不能让控制器对几百毫秒前的画面做动作。
- 输入保持状态明确管理：按下、持续、释放、取消、超时和焦点丢失都有闭环。
- 游戏状态变化或遇到未知局面时，暂停快回路并把摘要/关键帧交给 LLM 重新规划。

**测试先行：**

- 分别建立“LLM 截图单步操作”基线、“本地视觉控制”组和“结构化状态 + 本地控制”组。
- 对照记录任务成功率、平均完成时间、输入准确率、p95 反应时间、模型调用次数、token / 图像开销和 CPU/RSS。
- 验证本地控制器在 LLM 暂时无响应时能够安全停止，不会无限保持按键或持续错误动作。
- 验证用户手动接管后自动停止控制，不与用户输入竞争。

**验收标准：**

- 快回路不需要等待 LLM 请求才能继续处理一个已确认的局面。
- 在 60 Hz 测试夹具上，结构化观测路径以一个帧预算（约 16.7 ms）作为目标；实际结果以 p95 数据报告。像素路径若达不到，必须如实报告原因和可达到的频率，不能伪称毫秒级。
- 慢回路和快回路的延迟分别报告，不能将 LLM 推理时延隐藏在展示层。
- 所有控制都有取消、超时、用户接管和按键释放机制。
- 与截图逐次请求基线相比，任务成功率不得下降；速度或模型开销至少有一项显著改善。

### G3 — 一个真实网页游戏验证

**首个样本：** 4399 茶叶蛋大冒险（Cocos Creator），沿用已有测试记录和页面样本，不扩大为所有游戏。

**实验组：**

1. 当前截图理解 + 现有浏览器输入，作为基线。
2. 本地轻量视觉识别 + 本地控制器。
3. 若只读数据接口已被证明稳定，再增加 Cocos 场景只读数据路径。

**验收标准：**

- 同一关卡、相同起点，至少 20 次可重复试验；记录成功率、用时、输入次数、失败类型和延迟分布。
- 不以单次偶然通关作为适配器成立的依据。
- 不直接修改游戏状态；必须用正常输入让游戏自身完成逻辑和碰撞。
- 真实游戏页面遇到人工登录或验证，由用户处理；不把反机器人挑战纳入自动破解目标。
- 明确报告三组的差异，证据不足则停止，不扩展引擎支持。

## 7. Canvas 阶段：保留方向，严格条件启动

### C0 — 现有方案继续有效

`docs/PLAN_GRAPHICAL_SURFACE_RUNTIME.md` 是图形运行时的长期架构规划；本轮只做其与低延迟控制的接口协调，不重复建立统一场景模型。

### C1 — Cocos 只读垂直验证（尚未授权实现）

只有在 G3 的证据表明结构化场景状态能明显改善成功率、延迟或模型开销，且纯像素路径的局限确实是主要瓶颈时，才进入 C1。

**测试先行：**

- 先锁定实际 Cocos Creator 版本和可读取的数据来源。
- 测试场景节点身份、父子关系、位置/变换、可见性、生命周期、场景切换和 Frame 归属。
- 测试 Canvas / Surface / Viewport 坐标转换与 resize、DPR、camera transform。
- 测试部分读取、读取失败和版本不支持时的 fail-closed 行为。
- 测试读取本身的 CPU、内存和帧率开销。

**验收标准：**

- 只读路径，不改写游戏私有对象或内部状态。
- 每一个暴露字段都有来源和完整性说明。
- 对象身份在场景重建后正确失效，不沿用 stale reference。
- 读取数据与视觉观测可交叉验证；坐标映射在确定性夹具中通过。
- 性能开销必须低于预先约定预算，超预算则改为按需读取或停止。
- 只支持已经验证的 Cocos 版本范围，不把“检测到 Cocos”宣称为“支持 Cocos”。

### C2 — 第二种引擎

**没有自动启动条件。** 必须有第二个真实用户场景、明确收益、稳定数据来源、独立测试样本和维护成本评估；经证据审查后再决定是否立项。

## 8. 完成定义与最终交付

本轮全部完成时，必须留下：

- 一份 Docker 优化前后对比报告：构建上下文、镜像大小、系统依赖、启动时间、CPU/RSS、部署成功率。
- 一套可复跑 Docker 自动化测试和独立实例部署/升级/回滚流程。
- 一份游戏控制延迟研究和实验报告，拆分慢回路/快回路，明确真实可达的响应频率。
- 一份真实游戏对照结果：成功率、耗时、输入准确率、资源占用以及是否值得继续引入 Cocos 结构化读取。
- 如 Cocos 适配达到启动条件，再单独形成适配器设计和实现任务；否则保持 DEFERRED，并记录停止理由。

**任何一项没有真实数据、没有测试或没有验收证据，都不能标记为 DONE。**

## 9. 执行记录

| 日期 | 任务 | 状态 | 证据 / 结果 |
|---|---|---|---|
| 2026-12-15 | 检查 main 工作区和现有 Docker / Canvas 文档 | DONE | 检查时工作区干净、main 与 origin/main 同步；读取 Dockerfile、Compose、ignore、Canvas 规划和 NAS 手册 |
| 2026-12-15 | 原有 Docker 静态专项测试 | DONE | 2 个测试文件，13/13 PASS |
| 2026-12-15 | 新增 Docker 构建上下文/所有权测试 | DONE（单测层） | 8/8；所有权测试旧实现 RED，另有 `/data` root mount 集成失败后补测并修复 |
| 2026-12-15 | Docker 专项与全量回归 | DONE | Docker 部署 8/8 + Multi-Worker 5/5 + build context 8/8 = 21/21；全量 131 文件 / 2,352 项 PASS |
| 2026-12-15 | Compose 配置解析与 diff 检查 | DONE | Compose `config --quiet` PASS；`git diff --check` PASS |
| 2026-12-15 | 修正版本测试过期断言 | DONE | `test_runtime_identity.js` 改为读取 `package.json`；运行时逻辑未变 |
| 2026-12-15 | Docker 控制变量候选镜像及隔离 Compose | DONE（控制变量试验，不代表完整构建） | 复用旧 ARM64 镜像中的 Electron/生产依赖构建候选，inspect `.Size` 503,595,403 B；旧镜像 743,397,626 B；`healthy`、Viewer/MCP/volume owner 通过。该 32.3% 差值不作为完整镜像瘦身结论；本轮完整构建比较见 2026-12-16 记录 |
| 2026-12-16 | Colima ARM64 运行态基线 | PARTIAL | 完整 ARM64 镜像隔离实例：首个空卷冷启动旧样本约 65.2 秒；新独立卷重复测试，两次容器重建与一次手动 restart 均约 5 秒到 healthy（epoch 秒、1 秒轮询精度）。默认百度首页 idle 稳定 RSS 315.3–316.4 MiB / CPU 0.88–1.62% / PIDs 123；`example.com` 单页 RSS 373.6 MiB / 140 PIDs；关闭后 60 秒 RSS 333.7–334.0 MiB，仍高于 idle 平台，不能据此判定泄漏。Viewer/MCP 认证、18 工具、localhost port bind、六项持久凭据/CA 哈希与 /data marker 跨容器重建通过；NAS 4 GB 与真实游戏负载待测 |
| 2026-12-16 | Synology NAS 身份与网络初探 | PARTIAL | 在已登录 DSM 页面读取 DS124、DSM 7.2.2-72806、Realtek RTD1619B 4 核 1.7 GHz、4096 MB RAM；TCP 22/5000/5001 可连，SSH 公钥认证被拒绝。随后按用户授权从 Container Manager/File Station 进行候选导入准备。 | 硬件身份通过；还需独立候选容器的实际运行验收 |
| 2026-12-16 | Synology D1 ARM64 候选归档传输与导入尝试 | PARTIAL / BLOCKED（未导入） | 候选镜像 sha256:202129d3…，linux/arm64 / 24 层。传统 Docker Archive 1,336,588,288 B；SHA-256 b57f801c…e32cb。gzip 传输包 626,936,104 B；SHA-256 c843ecf7…be65a。19 个 32 MiB 分片均由 File Station 上传任务显示 100%；NAS helper 日志记录 GZIP_VERIFY=PASS、TAR_VERIFY=PASS、架构/层数/tag 正确。DSM Images 导入 File Chooser 进入持续遮罩；独立映像列表仍为 16 项，无候选 tag、无 Add Image 事件。未创建候选容器。13:11:59 CST 最终探测 TCP 5000/5001/22 可连，但 HTTP 5000 请求 4 秒零字节超时、HTTPS 5001 TLS 握手超时；DSM Web 服务不可用。证据见 docs/evidence/synology-d1-arm64-20261216/README.md | 传输与哈希校验 PASS；Docker daemon import / Viewer / MCP / 浏览 / restart / 资源验收 NOT VERIFIED。保留专用共享文件夹和两个已停止 helper；未触碰既有用户容器/项目/数据卷 |
| 2026-12-16 | Native AMD64 原生运行测试范围调整 | DEFERRED BY USER / NOT TESTED | 用户明确要求暂不测试 x86 Linux；Buildx 已构建 linux/amd64 镜像并通过架构/权限检查，但 QEMU 运行失败不代表原生 AMD64 失败。未执行原生 x86_64 Compose / Viewer / MCP 验收 | 不记 PASS、不将 QEMU 结果推广为原生平台结论；待用户重新授权后再测 |
| 2026-12-16 | ARM64 重复运行基准与镜像运行资产清单 | PARTIAL（本机 ARM64） | 在独立临时 Compose 项目、localhost-only 端口与新命名卷上，连续稳定 idle 6 个样本；单页 `example.com` 活动 RSS 约 374 MiB、PIDs 140，关闭后约 +18 MiB RSS 残留。另一完整 ARM64 容器完成 3 轮 open/read/close：renderer 固定 4 个、PIDs 回到 132，关闭后 `anon` 三轮总增约 0.72 MB，`file` 增约 7.2 MB；不支持每轮新增 renderer 的假设，但不证明完全无泄漏。两次容器重建和一次 restart 均约 5 秒到 healthy，数据卷 marker 和 6 个秘密/CA 文件哈希稳定。记录 347 Debian 包、105 production Node package dirs；证据清单存入 `docs/evidence/docker-baseline-arm64-20261216/` | 区分匿名内存与文件缓存；不把 file cache 增长误判为 renderer leak；D0 仍需 NAS/真实游戏测量；本机数据不替代 NAS 4 GB 结果 |
| 2026-12-16 | ARM64 Viewer 桌面后端检查 | PARTIAL（显示后端通过，远程帧流未验证） | 完整 ARM64 容器中 `Xvnc :1` 正常运行；X11 display 1600×1000 / depth24，Electron 窗口及 1280×800 百度页面窗口存在；Viewer HTTPS Basic Auth 200。容器没有 `xwd`，未取得桌面像素截图；未把 Viewer HTML 200 冒充成 WebSocket framebuffer 端到端验证 | 证明 X11/Electron 有可用显示窗口，远程 Viewer 实际视频帧仍留作独立验收；未修改镜像安装任何工具 |
| 2026-12-15 | Colima DNS 与 watchdog restart 根因修复 | DONE（本机运行环境） | VM 原 resolver 断链；旧 `223.5.5.5` 把 Docker Hub 域名解析到错误网段。持久配置改为 Mac 当前 DNS `47.251.1.115` / `47.253.62.38` 后，Registry `/v2/` 401、auth token 200；原 3 容器 RestartCount 固定 5、healthy，约 15 分钟无新 watchdog 事件。Mac DNS 和应用代码未修改 |
| 2026-12-16 | AMD64 Buildx 构建与架构检查 | PARTIAL / NATIVE RUNTIME DEFERRED BY USER | Colima VM Buildx 0.34.1 / BuildKit 0.30.0 构建完整 `linux/amd64` 镜像，inspect 638,510,905 B / 24 层；dpkg=amd64、Node=x64、Electron ELF machine=62、sandbox root:root / 4755。ARM64 Colima/QEMU 下 Electron headless 和桌面启动均崩溃；未用 legacy builder 结果冒充 AMD64，原生 x86_64 测试按用户指示暂缓，状态为 DEFERRED BY USER / NOT TESTED |
| 2026-12-16 | 完整 ARM64 Dockerfile 等价构建与 Compose 验收 | DONE（Colima ARM64） | 临时 Dockerfile 仅替换 APT/Kasm/Electron 下载端点；原 KasmVNC ARM64 SHA256 校验通过；Buildx 完成全部 20 步。第一版完整镜像 `sha256:c417a6dae0fa…`、packed `inspect .Size` 637,309,600 B、24 层；独立 Compose healthy，Viewer/MCP/导航/页面树/认证拒绝/重启持久性通过。生产 Dockerfile 本身未写入镜像源配置，NAS 仍待测 |
| 2026-12-16 | D1 排除 `tools/_oneoff/` 构建上下文 | DONE（ARM64 构建/运行验收） | 新测试先 RED（9 项 / 1 项失败），仅在 `.dockerignore` 增加 `tools/_oneoff/` 后 GREEN（9/9）；保留 `tools/coverage_probe.cjs`。BuildKit context `source.local` 约 42.7 MB → 3.838 MB（-91.01%）；`COPY . .` 层 42.5 MB → 3.61 MB（-91.51%）。过滤候选镜像 `sha256:202129d3…`，`inspect .Size` 604,215,543 B / `docker save` 604,240,384 B；相对第一版完整 ARM64 packed 内容再减 33,093,632 B（5.19%）。独立 Compose 约 5 秒 healthy，Viewer/MCP/18 工具/`example.com` 页面树/文件布局/所有权/sandbox/localhost 端口检查通过；NAS 和 native AMD64 仍待测 |
| 2026-12-16 | Docker 镜像大小口径复核 | DONE（统计口径修正） | `docker image save` tar 旧镜像 743,415,808 B、新 ARM64 637,334,016 B，差 14.27%；当前 Engine 29.5.2/containerd 的 `inspect .Size` 是 packed 内容口径，不包含 unpacked snapshot。`docker image ls` 显示累计 2.48 GB → 2.08 GB（取整），`system df -v` 受共享层引用影响，不能直接作为孤立镜像磁盘对照 | 后续统一分别记录 export tar、image ls 累计值、system df shared/unique；不得用 inspect `.Size` 宣称总磁盘占用 |
| 2026-12-16 | 回归与构建配置复核 | DONE | 最新 Docker 专项 Vitest 22/22；全量 `npm test` 131 文件 / 2,353 项；生产 Dockerfile Buildx `--check` 无警告；Compose `config --quiet` 与 `git diff --check` PASS |
| 2026-12-16 | 前台/后台 Canvas 帧率对照 | DONE（合成基准） | 1280×720 Canvas 后台 13 帧 / 3.402 秒（约 3.8 FPS）；前台且 `hasFocus=true` 时 182 帧 / 3.016 秒（约 60.3 FPS）；`browse_capabilities` 检出 1 个顶层 Canvas。后续游戏负载必须锁定标签页前台状态 |
| 2026-12-16 | 4399 游戏页只读观测 | PARTIAL（不是可玩游戏验收） | 完整 ARM64 镜像中打开 `茶叶蛋大冒险` 后，主页面枚举 13 个 iframe；游戏子 Frame `frame-4` 已完成 document load，`app/vendor/manifest/index.js` 等主要脚本均 HTTP 200，但 Frame 文本仍是“游戏载入中”、`canvasCount=0`、`window.cc/cclegacy=false`。游戏 iframe 重排后位于视口 `(167,235)`、640×360；该区域截图为全白。页面有健康提醒，另有隐藏 `ageDialog` 文本声明适用年龄 16+，其 `关闭` 链接当前不可见（0×0）；没有自动确认、点击或绕过年龄提示。页面打开和脚本下载不算游戏运行成功。页面活动时容器样本 RSS 638.3 MiB / CPU 9.55%；关闭标签 10 秒后 RSS 396.4 MiB，短时未回到空闲基线 |
| — | D2–D4 / G0–G3 / C1–C2 | PLANNED | D0 / D1 未退出前不进入下一实施阶段 |

## 10. 规划变更记录

以下记录本轮基于可复查证据作出的范围受限调整；没有跳过任何尚未通过的验收门槛：

| 日期 | 原计划 / 假设 | 新证据 | 调整决定 | 影响的测试与验收 |
|---|---|---|---|---|
| 2026-12-15 | D0 完成全部运行态基线后再进入 D1 | Colima hostagent / Lima 与 VZ VM 状态不一致，Docker socket / SSH 不通；随后通过 `colima stop --force` + `colima start` 安全恢复原实例，原数据盘与旧容器全部可见。构建层历史同时发现 340,418,560 B 的递归 chown 层 | 仅在确认旧实例恢复、旧镜像和容器可见后继续 D1；D0 仍 ACTIVE，D1 只验证这个已证实的大层，不扩大到系统依赖删减、架构迁移或部署拓扑变化 | Docker 专项 21/21；现有容器未停止；原磁盘/volume 未删除；候选镜像临时标签构建已清理 |
| 2026-12-15 | 运行身份测试使用固定版本期望值 | `package.json` 和运行时身份实现已使用 3.1.0，但测试仍硬编码 3.0.0 | 仅修改过期测试断言，改为读取 `package.json`，不更改运行时实现 | `test_runtime_identity.js` 9/9；最新全量回归 131/131 文件、2,352/2,352 项 PASS |
| 2026-12-15 | 第一次所有权实现未覆盖 Docker volume 根目录 | 第一候选容器健康检查失败：node 无权创建 `/data/auth`；检查证实 `/data` mount point 是 root，虽然 `/data/user-data` 等子目录已归 node | 保留 healthcheck 断言；先加 `/data` 根目录 owner 测试确认 RED，再将 `/data` 加入 `install -d -o node -g node`；禁止通过放松 healthcheck 绕过 | 构建上下文/所有权 8/8；独立 Compose healthcheck 通过；volume root 与 auth/tls 子目录可由 node 写 |
| 2026-12-15 | 临时构建结果留下 legacy builder 中间镜像 | 测试结束后发现虽然已删除候选 tags 和临时容器，Docker image store 仍有 40 个本轮 22:40–22:44 创建的 dangling intermediate；其余旧 dangling image 均为 12 月 13 日创建 | 不执行全局 prune；按本轮测试时间窗口识别每个 image ID，逐个检查无容器引用后显式删除。系统统计恢复到 22 个 images / 13.92 GB，历史构建资产保留 | 原 3 个容器继续 healthy；测试 volume 清空；system df 回到试验前基线；历史镜像未删除 |
| 2026-12-15 | Colima DNS 使用 `223.5.5.5` 即可满足 VM 网络 | `dig @223.5.5.5 registry-1.docker.io A` 返回 Facebook 网段 `157.240.1.9`，Mac 系统 DNS 的 `47.251.1.115` / `47.253.62.38` 返回 Docker Hub AWS 地址；持久日志证实 `ERR_NAME_NOT_RESOLVED` 导致 watchdog relaunch | 将 `~/.colima/default/colima.yaml` 的 `network.dns` 和运行 VM `/etc/resolv.conf` 改为 Mac 当前活动 DNS；Mac 系统 DNS 未改。Registry `/v2/` 返回 401、匿名 token GET 返回 200，原 3 个容器稳定观察约 15 分钟 | 原应用 RestartCount 固定 5，全部 healthy；无新 watchdog 事件；AMD64 BusyBox 拉取和执行成功 |
| 2026-12-15 | 标准 Debian 官方源速度足够完成镜像构建 | ARM64 标准 Dockerfile 在 `apt-get install` 203 包 / 约 177 MB 阶段因官方源吞吐过低而中止；USTC Bookworm main/updates/security 索引实测约 9.329 MB / 6 秒 | 仅在 `/tmp` 生成临时 Dockerfile，把容器内 APT URI 改为 USTC；APT 原生 Release/Packages 签名验证保留；正式 `Dockerfile` 和依赖列表未更改 | 后续完整 ARM64 构建通过，KasmVNC 原 SHA256 校验通过；此变更仅为构建环境下载路径，不写入产品配置 |
| 2026-12-16 | GitHub Release CDN 可稳定提供 KasmVNC 大文件 | HEAD 可访问但 GitHub Release 资产完整下载多次超时；Kasm 官方构建仓库 S3 中以 v1.5.2 标签解析出的固定提交资产可下载 | 临时 Dockerfile 将 KasmVNC 资产 URL 改为 Kasm 官方 S3 固定提交路径；版本仍为 1.5.2，ARM64/AMD64 原 SHA256 不放宽、不改写 | ARM64 与 AMD64 两份 `.deb` 均安装成功；SHA256 校验通过；生产 Dockerfile URL 未更改 |
| 2026-12-16 | legacy builder 的 `--platform=linux/amd64` 可代表 AMD64 构建 | Build 容器实测 `dpkg --print-architecture=arm64`，证明 legacy builder 实际仍运行 ARM64 | 停止并废弃该次错误的 AMD64 结论；改用 Colima VM 中 Buildx / BuildKit，并先用 BusyBox `TARGETPLATFORM` + `uname -m=x86_64` smoke 验证平台 | Buildx 构建出的 AI Browser 镜像 inspect 明确 `linux/amd64`；dpkg、Node、Electron ELF 均为 x86-64 |
| 2026-12-16 | QEMU AMD64 镜像可完成完整 Electron 运行验收 | AMD64 Electron 在 ARM64 Colima/QEMU 下出现 `clone: Invalid argument`、Chromium zygote 退出和 segmentation fault，headless 探测也失败；OOMKilled=false | 不将 QEMU 运行失败归因为应用代码或原生 AMD64 不兼容；保留已构建镜像，等待原生 x86_64 runner 验证 | AMD64 镜像构建/架构/权限 PASS；运行时状态标记为 QEMU 环境未通过、native AMD64 未验证，不计 D1 DONE |
| 2026-12-16 | 初版镜像 size 指标能代表 Docker 完整镜像占用 | 当前 Server 29.5.2 的 `DriverStatus` 为 `io.containerd.snapshotter.v1`；同一 ARM64 镜像 `inspect .Size` 与 `docker image save` tar 相差仅约 24 KB，却远低于 `docker image ls` / `system df -v` 的累计 size，Moby 已有专门修复 inspect 统计漏掉 unpacked snapshot 的提交 | 把 14.27% 明确限定为 packed/export 内容大小差；长期报告同时列 image ls 累计 size 与 system df shared/unique；不据当前镜像共享状态宣称精确的净磁盘释放 | 新旧 ARM64 的 `docker save` tar 637,334,016 / 743,415,808 B；`docker image ls` 累计显示 2.08 / 2.48 GB；现阶段 NAS/native AMD64 验收门槛不变 |
| 2026-12-16 | 使用 Docker inspect 的 StartedAt 与 Health.Log.End 相减计算启动耗时 | 容器 `StartedAt` 与 Health.Log 时间显示存在约 8 小时偏差，来自不同时间口径；直接相减会制造虚假的运行时间 | 作废该差值；使用同一 Mac shell 的 UTC epoch 秒在 compose up/restart 前计时，并以新的容器 PID + `healthy` 状态作为终点，轮询间隔 1 秒 | 两次同条件的有卷容器重建均约 5 秒到 healthy；手动 restart 约 5 秒；精度约 ±1 秒，不与首次空卷旧样本 65.2 秒合并 |
| 2026-12-16 | 重启后 TLS server cert/key 哈希变化意味着持久 CA 丢失 | `docker/generate-certs.sh` 每次启动都会删除旧 `server.key` / `server.crt` 并以 `/data/tls/ca.crt` + `ca.key` 重新签发；CA 的两个文件哈希始终稳定，`openssl verify` 返回 OK | 记录为预期的服务端证书轮换，不把 server cert/key 哈希列入应持久文件；持久化契约是 CA 与认证凭据稳定 | MCP token、Viewer admin token、viewer-password、kasmvnc-passwd、CA crt/key 六项哈希不变；server cert 变化且证书链验证通过 |
| 2026-12-16 | 可用 Node 原生 `--test` 直接执行 Docker 专项文件 | 文件导入 Vitest API，缺少 Vitest worker context 时全部报 `Vitest failed to access its internal state` | 将该次错误运行标注为 runner 使用错误，改用项目的 `npx vitest run` / `npm test` | Docker 专项 21/21 PASS；全量 131 文件 / 2,352 项 PASS；不把错误 runner 结果记为代码回归 |

| 2026-12-16 | Synology 候选导入未完成，DSM Web 管理面不可响应 | File Station 传输完成且 NAS helper SHA-256 校验通过，但 Container Manager 导入选择器持续遮罩，映像数不变；之后 TCP 端口可达、HTTP/HTTPS 服务无响应 | 停止继续创建/提交辅助容器，不重启 NAS/Docker，不碰已有容器和卷；保留候选归档、19 个分片和已停止 helper。待 DSM HTTP/HTTPS 恢复后从已校验归档继续，不重复上传 | 归档完整性 PASS；NAS image import 与运行验证 BLOCKED，D1 不标 DONE |
| 2026-12-16 | Native AMD64 原生运行测试暂缓 | 用户明确要求 x86 Linux 暂不测试 | 从本轮执行范围移除原生 AMD64 运行验收，明确记录 DEFERRED BY USER / NOT TESTED；不把架构检查或 QEMU 失败等同运行 PASS | AMD64 原生运行未测试；不计 PASS |
