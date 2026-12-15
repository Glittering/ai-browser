# Findings — Viewer 密码与 MCP Token 管理

## 当前实现
- docker/provision-viewer-auth.sh：优先读取 AI_BROWSER_VIEWER_PASSWORD_FILE；其次读取 AI_BROWSER_VIEWER_PASSWORD；否则沿用 /data/tls/viewer-password；只有首次无配置时才生成 32-byte random password。配置文件缺失/空/不可读、密码不足 12 字节或多行时 fail closed。
- 每次启动重建 KasmVNC kasmvnc-passwd hash，确保显式变更 Viewer password 后生效。首次自动生成的密码仅在首次启动日志打印一次，后续重启和自定义密码不打印。
- docker/provision-mcp-auth.sh：首次生成 MCP Bearer Token，持久保存在 /data/auth/mcp-token；普通重启不轮换。
- docker/provision-viewer-admin-auth.sh：首次生成独立 256-bit Viewer 管理密钥，保存在 /data/auth/viewer-admin-token，目录 0700 / 文件 0600；不写日志。
- docker/run-desktop.sh：先初始化 Viewer password、MCP Token、Viewer admin secret，再渲染 runtime Viewer page；避免 renderer 读取尚不存在的凭据。
- docker/render-viewer-config.cjs：把 MCP Token、独立 Viewer admin secret、MCP URL 和 rotate URL 注入 /tmp/kasmvnc-www/index.html；不写入镜像层、源码模板或持久卷。
- docker/index.html：登录首页默认隐藏 MCP Token，支持显示/复制、完整 MCP JSON 复制、确认后手动轮换、下载 CA、进入桌面。复制给 Agent 的 JSON 仅含 MCP Bearer Token，不含 Viewer 管理密钥。
- src/main/mcp_http_transport.js：/admin/token/rotate 要求精确 Viewer Origin + X-AI-Browser-Admin-Token。仅有 MCP Bearer Token 的 Agent 调用会 401。轮换更新 MCP token 文件和 runtime page，关闭已有 MCP sessions，旧 token 立即 401。普通 /mcp 不泛开 CORS。
- compose.yaml：传入 Viewer 外部端口、viewer-admin-token 文件路径和可选密码 env。自定义密码文件由部署者只读 bind mount，容器路径必须存在。
- 安全前提：任何能通过 Viewer Basic Auth 登录的人都可管理 MCP Token。因此 Viewer password 只应交给可信管理员；不要共享 Viewer 登录凭据。

## 实施和验证
- Viewer password、MCP token、Viewer admin secret 三套职责明确分离。
- 定向 Vitest：5 files / 25 tests PASS。
- 全量 Vitest：124 files / 2125 tests PASS，exit 0。
- Shell / JavaScript syntax、Compose config --quiet、STATE.json parse、git diff --check 均 PASS。
- 最终 ARM64 镜像已构建：ai-browser:synology-nas-ux-20261213-r1；Image ID sha256:2f1fb048cb784203f409880422e3f3f5e0b448c7e9cc51a2f39c96d4fdeb131b；TAR SHA256 0db833208d19fd470ea294cf0a1e125189badcc19a61eff6fc934fee6ba1e522。
- 临时容器启动检查：Viewer password / MCP token / Viewer-only admin credential provisioning、Viewer runtime homepage render、KasmVNC、Electron、MCP HTTPS listener 均在日志中确认；端口 6084 / 9236 可连接；临时容器和卷已删除。
- 群晖实际项目仍未升级；真实 Viewer 登录 / 管理页面轮换 / Agent MCP 端到端验收待导入新镜像后完成。

## 不做
- 不增加额外 Admin API container / 数据库 / Control Plane。
- 不自动轮换 MCP Token。
- 不在日志里打印显式配置的 Viewer 密码、MCP Token 或 Viewer admin secret。
- 不让 Agent 获取 Viewer Basic password 或 Viewer admin secret。
- 不增加 Worker、集群或公网反向代理。
## DSM native image import route discovery
- The reliable route is Container Manager → Images → Operations → Import → Add from file → From this DSM (not “From local device”). It opens DSM's own File Chooser overlay `#ext-comp-3535`.
- The chooser is initially outside normal semantic tree. Press Tab moves focus to `#ext-gen8875` (tree); `browse_get_tree({focused_only:true})` then exposes the tree and folder children. Expand `docker` → `ai-browser-nas-test`; choose `upgrade-20261213-r1` via its text anchor. Right pane verifies exactly one TAR: `ai-browser-synology-nas-ux-20261213-r1.tar` (709 MB, TAR).
- Press Tab from the tree focuses the file grid (`#ext-gen8891`); ArrowDown selects the single TAR row (`ext-gen9077`, class `x-grid3-row-selected`). The bottom `选择` button is enabled. This is standard UI keyboard navigation; no DOM click/value mutation is used.
- Candidate Compose still needs to be transferred to NAS. Existing active `/volume1/docker/ai-browser-nas-test/project/compose.yaml` remains untouched.
