# AI Browser 产品路线图

> 当前运营范围于 2026-12-13 冻结：**只维护已经部署在群晖上的一个 AI Browser Docker 实例**。当前优先把这一套服务的使用、配置、凭据、升级、备份和恢复说明做完整；不扩容 Worker，不建设集群或管理平台。

## 2026-12-15 工程效率与图形控制专项计划

用户已明确启动一项独立的、测试先行的工程改进规划，唯一执行入口为：

- [Docker 效率、Canvas 与低延迟游戏控制执行规划](../PLAN_RUNTIME_EFFICIENCY_AND_GAME_CONTROL.md)

该计划不改变上面的群晖部署拓扑，不授权扩容 Worker、增加公网服务或改动正式数据卷。当前顺序是先测量和优化 Docker，再研究本地快回路与 LLM 慢回路的游戏控制方式；Canvas / Cocos 适配仍然是有条件启动的后续阶段，不能提前扩大为通用引擎支持项目。

## 当前阶段：群晖单机实例的使用与维护

状态：已有容器部署成功并显示健康，进入文档和日常运维收尾。

当前部署：

| 项目 | 当前值 |
|---|---|
| NAS | Synology DS124 / DSM 7.2.2-72806 / ARM64 / 4 GB RAM |
| NAS 地址 | 192.168.0.35 |
| Compose 项目 | ai-browser-nas-test |
| 容器 | ai-browser-synology-test |
| 镜像 | ai-browser:synology-nas-test-20261213 |
| Viewer | https://192.168.0.35:6083 |
| MCP | https://192.168.0.35:9235/mcp |
| 数据卷 | ai-browser-nas-test_ai-browser-data（以 NAS 上实际卷名为准） |

### 当前架构

一台 NAS → 一套 Docker Engine → 一个 Compose 项目 → 一个容器 → 一个 Electron 浏览器桌面和一个持久化 /data 数据卷。

- 人类通过 HTTPS Viewer 查看真实 Electron 桌面并完成网站登录、扫码或人工验证。
- 局域网 Agent 通过独立 HTTPS MCP Streamable HTTP + Bearer Token 操作同一个浏览器。
- Viewer Basic Auth、Agent MCP Bearer Token 和 Viewer 内部管理密钥三者分离；Agent 不需要 Viewer 密码，也不能用 MCP Token 管理自身凭据。
- 浏览器 Profile、Cookie、下载、TLS CA、Viewer 凭据、MCP Token 和 Viewer-only 管理密钥保存在同一个命名数据卷。
- Docker 使用 bridge 网络；NAS 6083 映射容器 6080，NAS 9235 映射容器 9233。
- 内部控制 WebSocket 9223 不发布；不使用 host 网络，不做公网端口映射。

### 已完成

- ARM64 镜像已导入群晖；本轮 TAR 内 13 个 RootFS layer diff ID 与本地构建镜像一致。
- 容器已启动，DSM Container Manager 状态显示 Up - 良好。
- 从局域网到 Viewer 6083 和 MCP 9235 的 TCP/TLS 入口可达。
- Viewer 未认证时返回 HTTP 401 Basic Auth challenge；用户已在浏览器看到 Viewer 账号密码框，证明请求到达 Viewer 认证层。
- MCP 未认证时返回 HTTP 401 Bearer challenge，这是预期认证行为。
- 内部健康检查使用持久化凭据检查 Viewer、MCP 和内部控制监听。
- 当前实例没有修改群晖中原有的其他项目和容器。

### 候选版本开发与自动化验证（尚未部署到群晖）

- Viewer 密码支持只读文件 / Docker 环境变量预设；未设置时首次随机生成、持久化，并仅在首次启动日志显示一次。
- Viewer 登录后的管理首页支持显示 / 复制 MCP Token、复制 Agent MCP JSON、手动确认轮换。
- Viewer 管理权限使用独立的 `/data/auth/viewer-admin-token`；MCP Bearer Token 单独不能轮换自身，内部管理密钥不会出现在 Agent JSON。
- 手动轮换更新 Token 持久文件和管理页、关闭旧 MCP sessions、立即拒绝旧 Token；普通重启不会轮换。
- 自动化回归 124 files / 2125 tests PASS；最终 ARM64 镜像 `ai-browser:synology-nas-ux-20261213-r1` 已构建并导出。临时容器启动检查通过，临时资源已清理。

### 当前尚未完成的上线验收

- 群晖仍运行 `ai-browser:synology-nas-test-20261213`；新版 `ai-browser:synology-nas-ux-20261213-r1` 尚未导入并更新现有项目。
- 外部 Viewer 登录、管理页手动轮换、真实 Agent MCP initialize / tools/list / 浏览操作须在群晖更新后完成。
- 每台客户端都需要信任当前实例的私有 CA；系统级证书信任和不同 MCP 客户端的 CA 配置需要按设备完成。
- 手动备份流程已写入操作手册，但 DSM 自动备份任务和完整恢复演练尚未完成。
- “Up - 良好”证明容器内检查通过，不等于所有外部客户端已验收。

## 当前工作清单

1. 完成并维护 [群晖单机 Docker 部署与使用手册](SYNOLOGY-SINGLE-INSTANCE-GUIDE.md)。
2. 按手册完成 Viewer 密码、MCP Token 和 CA 证书交付，避免凭据散落在提示词或日志。
3. 为现有 /data 命名卷建立可信备份，并做一次受控恢复演练。
4. 补齐外部 MCP 客户端的真实认证连接验收。
5. Viewer 自定义密码、登录后 Token 管理和独立管理员密钥的代码、文档与自动化测试已完成；下一步只需将候选镜像更新到原群晖项目并完成真实验收。后续只针对现有单机实例处理实际出现的可靠性、安全和易用性问题。

## 暂停的方向

以下方向保留为已有设计/实验记录，但**不是当前要实施的工作**：

- 新增第二个或更多 Docker Worker。
- 每个 Agent 一个独立容器的自动创建、扩容和生命周期管理。
- 集群、Scheduler、Supervisor、Control Plane、Worker Pool 或管理后台。
- 每个 Agent 独立 Docker Engine。
- 公网 Tunnel、路由器端口映射、反向代理或 ChatGPT Hosted MCP 接入。
- 为远程桌面增加独立媒体服务器、WebRTC 或游戏串流。

不要因为仓库中存在 `scripts/worker.sh` 或多 Worker 测试，就把多 Worker 扩容当成当前部署的前置步骤。当前群晖运行这一个项目即可。

## 已完成的历史工程能力（保留，不继续扩展）

此前已完成并记录过多 Worker Docker / HTTPS MCP 的架构设计和双容器测试，包括不同容器、命名卷、端口、CA、Token 的隔离，以及 MCP initialize / tools/list / browse_tabs 验证。详见：

- [多 Worker 验收报告](MULTI-WORKER-CLOSEOUT-REPORT.md)
- [远程部署技术基线（历史验收记录）](REMOTE-DEPLOYMENT-BASELINE.md)
- [当前机器状态与测试证据](STATE.json)

这些记录用于说明代码能力和历史测试结果，不代表用户现在要求继续扩容。

## 更远期产品想法（暂停，不进入当前计划）

Canvas / Web App、网页游戏、互动内容、云游戏或远程串流都可以以后单独讨论。当前不为这些方向增加依赖、容器、服务或管理复杂度。

