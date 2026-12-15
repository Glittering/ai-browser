# Docker Web Desktop 实施约束

## 范围

唯一目标：现有 Electron AI Browser 在一个 Docker 容器内运行，并通过一个 LAN HTTPS Viewer 看到、操作同一个桌面。

## 不可变约束

- 不修改原生桌面运行方式。
- 不重构现有浏览器核心、Agent 分组、无痕 Session 或 MCP 语义。
- 不把 AI Browser 无认证 JSON-RPC WebSocket 改为 `0.0.0.0`。
- 不发布内部 WS 端口或原始 VNC 端口；只发布 Viewer。
- 不使用 Docker host networking；保持 bridge 隔离。
- 容器内 Electron 以非 root 用户运行。
- Compose 不使用 `init: true`；镜像入口只保留 Tini。
- Docker 模式固定 `AI_BROWSER_GPU=off`，不依赖 `/dev/dri`。
- 用户数据、下载和 TLS CA 必须位于持久化卷。
- NAS IPv4 必须由 `.env` 指定并与浏览器访问地址匹配。
- Viewer 必须通过 HTTPS/WSS 工作；IME 默认开启；全屏后启用 Keyboard Lock。
- 不新增本阶段未要求的服务、管理面或身份系统。

## 测试要求

1. 新增 Docker 配置与启动脚本时，先写失败的自动化契约测试。
2. 静态检查只证明配置文件满足约束，不等于 Docker 镜像已能构建。
3. 必须在真实 Linux Docker 环境执行 build、up、health、HTTPS Viewer 和 input tests。
4. 人工验收真实 Chrome/Edge Viewer：中文 IME、全屏快捷键、双向剪贴板、鼠标、滚轮、标签栏、分组、无痕组和弹窗。
5. 证书验收：客户端信任 CA 后 `window.isSecureContext === true`，HTTPS 和 WSS 无证书错误。
6. 重启与重建容器后检查 Profile/Cookie、下载文件和 Root CA 是否保留。
7. 最后运行已有相关自动化测试；不允许把当前工作区中原有未提交改动误算为本次 Docker 改动。

## 报告规则

分别报告：静态契约测试、证书链/SAN 验证、镜像构建、容器启动、远程 IME、快捷键、剪贴板、持久化、原生桌面回归。未在真实 Docker 环境执行的项目明确标记 NOT RUN，不得报告 PASS。
