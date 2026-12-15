# Viewer 密码与 MCP Token 友好管理

## 目标
1. Viewer 密码可从只读文件或 Docker 环境变量设置；都没设置时才首次随机生成并持久化。
2. Viewer Basic Auth 登录后，首页可显示/复制 MCP Token、复制完整 MCP JSON、手动重新生成 Token。
3. MCP Token 不因重启、容器重建或升级自动轮换。
4. Viewer 管理权限与 Agent MCP Bearer Token 分离：Agent 不能自行轮换 Token。
5. 不增加 Worker、管理服务、容器或集群；改造当前 Viewer 和现有 MCP HTTPS 服务。

## 约束
- 保留现有群晖单容器部署和 /data 数据卷。
- Viewer 密码文件与 MCP Token 保存在持久卷；只在首次随机生成时将自动 Viewer 密码打印一次给 DSM 管理员；自定义密码、MCP Token 和 Viewer 管理密钥不写入日志。
- 只公开 CA 证书，不公开 CA 私钥或 TLS 私钥。
- 管理 API 必须 HTTPS、独立 Viewer 管理密钥认证、精确 Viewer Origin allowlist；MCP 主路径不开放 CORS。
- 手动轮换后旧 MCP Token 立即失效，已有 MCP session 关闭，Viewer 首页运行时配置同步更新。
- Agent MCP Bearer Token 单独不能调用轮换接口；管理密钥不显示、不复制、不交给 Agent。
- 不修改无关 ER-010B/ER-013 逻辑。

## 阶段
| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 | 读取现状、确认方案和工作区 | complete |
| P1 | Viewer 密码支持文件/环境变量、持久化 fallback、Kasm hash 同步 | complete |
| P2 | MCP HTTPS 管理 API：精确 Origin + 独立 Viewer admin secret + 手动轮换 + session 失效 | complete |
| P3 | Viewer 首页 Token 显示/复制、MCP JSON 复制、手动轮换、CA 下载和进入桌面 | complete |
| P4 | Compose、启动顺序、文档和自动化测试 | complete |
| P5 | 定向 + 全量回归、ARM64 构建、临时容器启动检查 | complete |
| P6 | 导入群晖现有项目、保留原数据卷并完成真实外部 HTTP 验收 | pending |

## 核心决策
- Viewer 密码优先级：AI_BROWSER_VIEWER_PASSWORD_FILE > AI_BROWSER_VIEWER_PASSWORD > 持久化已有密码 > 首次随机生成。
- 显式指定密码文件但文件缺失/为空时 fail closed；不静默回退随机值。
- 环境变量可通过 Docker inspect / DSM 项目配置查看，密码文件更安全。
- 只在系统首次随机生成 Viewer 密码时将值输出到 Container Manager 启动日志一次；重启不重印，自定义密码不打印。
- Viewer 管理首页受 KasmVNC Basic Auth 保护；首页运行时注入当前 MCP Token、MCP URL 和 Viewer-only 管理密钥。
- Viewer 管理密钥独立持久化到 /data/auth/viewer-admin-token，权限 0600，不写日志、不显示、不复制、不放进 MCP JSON。
- 手动轮换 API 复用现有 MCP HTTPS listener，仅允许精确 Viewer Origin + X-AI-Browser-Admin-Token。Agent MCP Bearer Token 单独调用必须 401。
- 成功轮换时原子更新 MCP Token 文件及 Viewer 运行时首页、关闭旧 MCP session、立即拒绝旧 token；刷新页面仍显示新 token。
- 正常启动、重启、重建和镜像升级都保留已有 MCP Token，不自动轮换。
- 不增加额外管理服务和容器；不扩大到多 Worker / 集群。

## 当前发布状态
- 代码 / 文档 / 测试实现已完成；管理员与 Agent 凭据边界刚刚加强。
- 定向测试：5 files / 25 tests PASS。全量回归：124 files / 2125 tests PASS，exit 0。
- ARM64 最终候选镜像已构建并导出：`ai-browser:synology-nas-ux-20261213-r1`；Image ID `sha256:2f1fb048cb784203f409880422e3f3f5e0b448c7e9cc51a2f39c96d4fdeb131b`；TAR SHA-256 `0db833208d19fd470ea294cf0a1e125189badcc19a61eff6fc934fee6ba1e522`。
- DSM 现有项目尚未导入候选镜像；运行实例仍是旧版 `ai-browser:synology-nas-test-20261213`，容器和 `/data` 卷未改动。最终 NAS Compose 位于 `/tmp/compose-nas-ux-r1.yaml`，SHA-256 `5a08573bf37bc71ec232f26062c01970025820a052c58de747997c625a9d087b`。

## 安全 / 验收边界
- 自动化测试覆盖密码文件/环境变量、密码哈希重建、错误密码源 fail closed、首次随机密码单次输出、Viewer admin secret 初始化/权限、精确 Origin、管理员密钥认证、MCP Bearer 不得轮换、Token 轮换、旧 session 失效、首页同步和服务重启后 Token 保持。
- 临时 ARM64 容器启动日志确认 Viewer 密码、MCP Token、Viewer 管理密钥初始化，Viewer 首页渲染、KasmVNC、Electron 和 MCP HTTPS listener 启动；测试端口可连接。临时容器和数据卷已移除。
- 受平台安全限制，使用临时真实密钥进行外部 HTTP 登录/轮换探测被拦截；未尝试换用其他执行路径绕过。
- 群晖现有项目还未升级；真实 NAS 登录后 UI 和外部 Agent MCP 验收待升级后进行。
- 不触碰现有数据卷，不删除旧镜像，除非新版本上线且验收完成。