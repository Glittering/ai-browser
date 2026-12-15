# Progress — Viewer 密码与 MCP Token 管理

## 2026-12-13
- P0 完成：恢复项目状态，确认工作区含旧有未提交实现，避免覆盖无关代码。
- P1 完成：Viewer 密码文件/环境变量配置；文件优先；无配置首次随机生成并持久化；密码 12+ bytes；错误文件/弱密码 fail closed；每次启动同步 KasmVNC hash；首次随机密码只在首次日志提供。
- P2 初版完成后做安全复核：发现 MCP Bearer Token 不应同时拥有管理员轮换权限。已新增独立 Viewer 管理密钥，持久化在 /data/auth/viewer-admin-token，运行时只注入 Basic-Auth 保护的 Viewer 首页；管理 API 要求 X-AI-Browser-Admin-Token + 精确 Origin。MCP Token 单独调用轮换接口 401。
- P3 完成：Viewer 登录首页有 Token 显示/复制、MCP JSON 复制（仅含 Agent Bearer Token）、手动轮换确认、CA 下载、进入桌面操作；管理密钥不显示也不进入 Agent 配置。
- P4 完成：Dockerfile、Compose、启动顺序、中文 README、Docker README、单机手册、D-021 决策和 STATE.json 已同步更新。
- 当前定向测试：5 files / 25 tests PASS。
- P5 完成：全量 Vitest 124 files / 2125 tests PASS；Shell / JS syntax、Compose config、STATE JSON 和 git diff 检查通过。最终 ARM64 镜像 `ai-browser:synology-nas-ux-20261213-r1` 已构建并导出，Image ID `sha256:2f1fb048cb784203f409880422e3f3f5e0b448c7e9cc51a2f39c96d4fdeb131b`，TAR SHA256 `0db833208d19fd470ea294cf0a1e125189badcc19a61eff6fc934fee6ba1e522`。NAS Compose `/tmp/compose-nas-ux-r1.yaml` 已校验，SHA256 `5a08573bf37bc71ec232f26062c01970025820a052c58de747997c625a9d087b`。
- P6 待完成：最终临时 ARM64 容器确认 Viewer/MCP/admin secret provision、首页渲染、KasmVNC、Electron、MCP HTTPS 和两个端口启动；临时资源已清理。群晖新版镜像尚未导入；现有 NAS 容器、项目和 `/data` 数据卷未修改。部署时必须更新原项目，保持项目名/容器名/卷，包含 `AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE=/data/auth/viewer-admin-token` 和 `AI_BROWSER_VIEWER_HOST_PORT=6083`。真实 Viewer 登录、轮换和外部 Agent MCP 验收待升级后完成。
- P6 deployment continued: reconnected to the existing DSM AI Browser session. Discovered the Container Manager `Import → Add from file → From this DSM` route opens a native DSM File Chooser. Its dialog is not shown in the normal page tree until focus is moved into it with Tab; `browse_get_tree({focused_only:true})` then exposes its tree. Navigated `/volume1/docker/ai-browser-nas-test/upgrade-20261213-r1/` and verified the right pane contains exactly one item: `ai-browser-synology-nas-ux-20261213-r1.tar`, 709 MB, TAR. Moved focus to file grid and ArrowDown selected the TAR (`x-grid3-row-selected`, active descendant `ext-gen9077`); bottom `选择` button is enabled. Not yet submitted or imported at this checkpoint.
