# Docker / NAS 单机运行说明

当前运营范围是：**一台 NAS、一个 Compose 项目、一个 AI Browser 容器、一个持久化数据卷**。当前群晖实例的完整操作手册在：

- [群晖单机 Docker 部署与使用手册](../docs/product/SYNOLOGY-SINGLE-INSTANCE-GUIDE.md)

## 当前实例速查

| 项目 | 当前值 |
|---|---|
| NAS | Synology DS124 / DSM 7.2.2 / ARM64 |
| 项目名 | `ai-browser-nas-test` |
| 容器名 | `ai-browser-synology-test` |
| 当前已部署镜像 | `ai-browser:synology-nas-test-20261213` |
| 新版交互镜像（尚未导入 NAS） | `ai-browser:synology-nas-ux-20261213-r1` |
| Viewer | `https://192.168.0.35:6083` |
| MCP | `https://192.168.0.35:9235/mcp` |
| 数据卷 | `ai-browser-nas-test_ai-browser-data` |

## 面向使用者的凭据流程

- Viewer 用户名固定为 `ai-browser`。
- Viewer 密码可通过 `AI_BROWSER_VIEWER_PASSWORD_FILE` 或 `AI_BROWSER_VIEWER_PASSWORD` 预先设置；文件优先。都未设置时只在首次初始化时自动生成，后续重启沿用持久值。
- 首次自动生成的 Viewer 密码只在容器首次启动日志中显示一次；显式配置的密码不会打印到日志。推荐使用只读密码文件，环境变量会出现在 Docker inspect / DSM 项目配置中。
- 通过 Viewer Basic Auth 登录后，管理首页可以显示/复制 MCP Token、一键复制 MCP JSON，并且只有管理员手动点击“重新生成 Token”才会轮换。
- MCP Token 轮换后立即失效旧 Token，并关闭旧 MCP sessions；需要更新 Agent 配置并重新连接。重启、更新镜像不会自动轮换 Token。
- Viewer 管理权限与 Agent MCP 凭据分开：容器另行生成持久化的 `/data/auth/viewer-admin-token`，只注入通过 Viewer Basic Auth 保护的运行时管理页；不显示、不复制、不放入 MCP JSON，也不交给 Agent。只有管理员页面能携带它调用手动轮换接口。
- 因此，**Agent 即使拥有自己的 MCP Bearer Token，也不能轮换 MCP Token**；只有通过 Viewer 登录的管理员才能管理连接密钥。
- 页面下载公共 CA 证书；CA 私钥、TLS 私钥和 Viewer 管理密钥永远不交付给 Agent。

## 网络和安全边界

- Docker 使用 bridge 网络，通过 NAS 端口映射提供访问；当前不使用 host 网络。
- Viewer 6083 → 容器 6080，HTTPS Basic Auth。
- MCP 9235 → 容器 9233，HTTPS Streamable HTTP + Bearer Token。
- Token 管理 API 只允许精确配置的 Viewer HTTPS Origin，并要求独立 Viewer 管理密钥；不接受单独的 MCP Bearer Token，也不会给 MCP 主路径泛开 CORS。
- 浏览器控制 WebSocket 9223 只在容器内部监听，不发布。
- 浏览器 Profile、Cookie、下载、证书和所有凭据保存在命名数据卷 `/data` 中。

## 文件职责

- 根目录 `Dockerfile`：构建 ARM64 / AMD64 Linux 镜像。
- 根目录 `compose.yaml`：通用源码构建模板；当前群晖使用 NAS 项目目录中独立的 Compose 文件，不要未经检查直接覆盖。
- `docker/provision-viewer-auth.sh`：读取自定义密码文件/环境变量；未配置时首次生成并持久化密码；同步 KasmVNC hash。
- `docker/provision-mcp-auth.sh`：首次生成 MCP Bearer Token；后续启动保留原 Token。
- `docker/provision-viewer-admin-auth.sh`：首次生成独立 Viewer 管理密钥并保存在 `/data/auth/viewer-admin-token`；不输出密钥。
- `docker/run-desktop.sh`：启动 KasmVNC、Openbox、Electron 和 MCP HTTPS 服务，并准备受保护的管理首页。
- `docker/render-viewer-config.cjs`：将 MCP Token、Viewer 内部管理密钥和连接地址注入运行时首页；不写入镜像模板或持久卷。
- `docker/generate-certs.sh`：生成并持久化本地 CA / HTTPS 服务器证书。
- `docker/kasmvnc.yaml`：远程桌面、TLS、IME 和剪贴板配置。
- `docker/index.html`：登录后的管理首页；提供 MCP Token 查看/复制/手动轮换、CA 下载和进入桌面。
- `docker/patch-kasmvnc-viewer.cjs`：固定版本 KasmVNC Viewer 的剪贴板桥接补丁。
- `docker/healthcheck.cjs`：容器内健康检查。
- `src/main/mcp_http_transport.js`：MCP HTTPS transport、MCP Bearer 鉴权、独立 Viewer 管理密钥校验、Host / Viewer Origin 检查、手动 Token 轮换和 session 生命周期。

## 当前不在操作范围内

不扩增 Worker，不建设集群 / 调度 / 控制平面，不配置公网 Tunnel 或公网反向代理。仓库中的 `scripts/worker.sh` 和多 Worker 设计记录是已有的扩展实验/辅助实现，不是当前群晖单机实例的日常管理入口；当前请按上方单机手册操作。
