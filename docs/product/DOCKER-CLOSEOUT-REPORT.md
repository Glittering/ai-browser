# Docker Web Desktop 收尾报告

日期：2026-12-13

## 交付结果

最终镜像已部署到 Mac 的 Colima Linux ARM64 Docker 环境。容器名 ai-browser，镜像 sha256 为 6b4661c5944fb17aba3187a14e7e2b9b49f39496ef8a01fb8c3621cf5bb763b1。容器最终状态 running / healthy，重启计数 0。

访问入口：https://192.168.0.165:6080

Viewer 现在强制 HTTPS Basic Auth。用户名 ai-browser；密码在 Docker 主机执行：

    docker exec ai-browser cat /data/tls/viewer-password

不要把密码发给不可信用户。所有认证客户端共享同一个桌面与浏览器 Profile。

## 本轮修复

1. 启用 KasmVNC HTTPS Basic Auth，密码和 KasmVNC hash 存在持久卷 /data/tls，权限 0600。
2. Healthcheck 使用持久凭据访问 Viewer，并同时检查内部 AI Browser 控制 listener。
3. 修复 KasmVNC 1.5.2 启动器过早读取默认 ~/.kasmpasswd 的问题：默认路径符号链接到持久卷密码文件。
4. 修复容器重启后的 stale X11 lock/socket 恢复。仅在 xdpyinfo 确认 display 不可达时执行清理。
5. 将 @modelcontextprotocol/sdk 升级到 1.32.2，ws 升级到 8.23.2，并刷新受影响传递依赖锁定版本。
6. 把运行时生产依赖审计和客户端手动验收边界写入产品状态与部署文档。

## 实机测试

| 项目 | 结果 |
|---|---|
| ARM64 Docker 镜像构建 | PASS |
| clean npm ci --omit=dev | PASS，0 vulnerabilities |
| npm audit --omit=dev | PASS，0 vulnerabilities |
| Viewer HTTPS Basic Auth | PASS，匿名 401 / 错误密码 401 / 正确密码 200 |
| Healthcheck | PASS，认证 Viewer + 内部 WS listener |
| 连续三轮 compose restart | PASS，每轮 running / healthy |
| 密码、hash、CA 持久化 | PASS，重启后 SHA256 不变 |
| X11 初始 Electron 聚焦 | PASS |
| 发布端口 | PASS，仅 6080；9223 不发布 |
| Tini / GPU | PASS，单 Tini；GPU off |
| 原生 macOS 拼音候选 UI | 待手动验收 |
| macOS 客户端 CA Always Trust | 待手动确认 |
| 认证版 Viewer 双向剪贴板再次验收 | 待手动验收；此前未启用认证时已通过 |
| 完整 OS 快捷键矩阵 | 待手动验收 |
| NAS/Linux、amd64、Chromium sandbox | 未在本机环境验收 |

## 依赖安全

运行镜像仅安装生产依赖，Docker 实际 npm ci --omit=dev 与 npm audit --omit=dev 都报告 0 vulnerabilities。

完整开发/测试/打包依赖树仍有 18 条审计记录：14 moderate、2 high、2 critical，主要由 Vitest 与 electron-builder 工具链触发。修复建议会跨主版本改变测试/打包工具，因此未在这轮 Docker-only 收尾中盲目升级；这些依赖不进入运行镜像。

## 备份

- 原始 Docker 数据备份：/tmp/ai-browser-docker-backup-20261213.tar.gz
- 认证版上线前备份：/tmp/ai-browser-data-preauth-rollout.tar.gz
- 既有命名卷 ai-browser-element-pipeline_ai-browser-data 持续复用，没有被删除。

## 明确限制

- 私有 CA 文件链可验证，但 macOS 登录钥匙串导入不等于系统/浏览器已信任；必须完成 Always Trust 并无证书绕过测试。
- Colima 不允许 Chromium 创建所需 PID/user/network namespaces，当前运行模式明确使用 --no-sandbox；Electron 为非 root 且使用 Docker bridge。
- Viewer 只适合可信 LAN/VPN，不得公网暴露。Safari 不是受支持的直接 Basic Auth WebSocket 客户端。

## 暂停点

本轮仅完成 Docker Web Desktop 收尾。没有开始多 Agent 容器、Control Plane、远程 MCP、Canvas、网页游戏或串流下一阶段。
