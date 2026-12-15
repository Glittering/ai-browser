# AI Browser 群晖单机 Docker 部署与使用手册

> 当前操作基线：**一台群晖 DS124、一个 Docker Compose 项目、一个 AI Browser 容器、一个持久化数据卷**。本文只说明当前单机实例的部署、使用和维护，不要求部署多个 Worker，不涉及集群、调度器或集中管理平台。
>
> **版本状态（2026-12-13）：** 群晖当前仍运行 `ai-browser:synology-nas-test-20261213`。包含自定义 Viewer 密码、Viewer 管理员密钥隔离和登录后 MCP 管理页的新镜像 `ai-browser:synology-nas-ux-20261213-r1` 已在开发机 ARM64 构建并导出，但尚未导入/更新到群晖；因此本手册第 2、4 节描述的是新版本升级后的目标交互，当前 Viewer 首页在升级前不会出现这些新控件。

- 文档日期：2026-12-13
- 当前群晖：Synology DS124 / DSM 7.2.2-72806 / ARM64 / 4 GB RAM
- 当前 NAS 地址：`192.168.0.35`
- Container Manager 项目：`ai-browser-nas-test`
- 容器：`ai-browser-synology-test`
- 镜像：`ai-browser:synology-nas-test-20261213`
- Compose 文件：`/volume1/docker/ai-browser-nas-test/project/compose.yaml`
- 命名数据卷：`ai-browser-nas-test_ai-browser-data`

本手册里的当前地址和项目名是这次真实部署的实例值。以后 NAS 地址变化时，先按“修改 NAS 地址”章节更新，不要机械照抄旧 IP。

---

## 1. 先理解整体结构

当前部署只有一个浏览器实例：

```text
局域网电脑 / 本地 Agent
       |                         |
       | HTTPS + Basic Auth      | HTTPS + MCP Bearer Token
       v                         v
192.168.0.35:6083             192.168.0.35:9235/mcp
       |                         |
       +----------- NAS ---------+
                   |
          Docker bridge 网络
                   |
       ai-browser-synology-test
          |        |         |
       Electron  KasmVNC   MCP HTTPS
          |        |         |
          +--------+---------+
                   |
             /data 持久卷
       ┌───────────┼────────────┐
    user-data   downloads    tls / auth
    浏览器资料   下载文件      证书和密钥
```

### 1.1 三个东西不要混淆

| 对象 | 当前值 | 用途 |
|---|---|---|
| Docker 镜像 | `ai-browser:synology-nas-test-20261213` | 软件本体和运行环境；升级镜像不会自动替代数据卷 |
| Compose 项目 | `ai-browser-nas-test` | 管理这个容器的配置、网络和生命周期 |
| 命名数据卷 | `ai-browser-nas-test_ai-browser-data`（Compose 按项目名自动加前缀；以 NAS 上 `docker volume ls` 的实际结果为准） | 长期保存浏览器资料、下载、证书和密钥 |

File Station 里的项目目录保存 Compose 文件，不等同于 Docker 命名数据卷。浏览器 Profile 和凭据不保存在 `project/compose.yaml` 旁边。

### 1.2 当前网络模式

使用 Docker 默认 **bridge** 网络，通过 NAS 主机端口映射访问容器。不是 host 网络，也不需要切换成 host。

| NAS 局域网端口 | 容器内部端口 | 服务 | 是否对局域网发布 |
|---:|---:|---|---|
| 6083 | 6080 | KasmVNC 真实桌面 Viewer | 是，HTTPS + Basic Auth |
| 9235 | 9233 | MCP Streamable HTTP | 是，HTTPS + Bearer Token |
| — | 9223 | AI Browser 内部控制 WebSocket | **否，只在容器内部使用** |

容器内部地址（本轮启动时为 `172.20.0.2`）是 Docker bridge 的动态地址，不要把它写进 Agent 配置。局域网客户端统一使用 NAS 地址和映射端口。

### 1.3 当前验收边界

- 容器在 DSM 中显示 `Up - 良好`；其内部健康检查会验证认证后的 Viewer、MCP 和私有控制监听。
- 从局域网电脑访问 Viewer 端口已到达 HTTPS Basic Auth 挑战；你在浏览器中看到账号密码框，证明 LAN 地址、端口映射和 Viewer 认证入口已经连通。
- 从局域网探测 MCP 端口已到达 HTTPS Bearer Auth 挑战；未带 Token 返回 401 是预期行为。
- **本轮还没有完成外部 MCP 客户端使用真实 Token 的完整 initialize / tools/list 验收**。不能仅凭端口开放或 401 就宣称 Agent 已完成端到端接入。

**不要发布 9223、5900，也不要在路由器上做公网端口映射。** 9223 是内部控制接口，不是给 Agent 直接连接的 MCP 入口。

---

## 2. 当前实例怎么访问

### 2.1 人通过网页看真实桌面

打开：

`https://192.168.0.35:6083`

认证方式：HTTPS Basic Auth。

- 用户名：`ai-browser`
- 密码：可由管理员通过 `AI_BROWSER_VIEWER_PASSWORD_FILE` 或 `AI_BROWSER_VIEWER_PASSWORD` 预先设置；未设置时首次生成一次，保存在数据卷 `/data/tls/viewer-password`，后续重启沿用。
- 这个密码**不是 DSM 账号密码**，也不是 MCP Token。

首次访问可能先看到证书警告。证书信任和登录是两件独立的事：

1. 首次使用先按第 4 节信任此实例的 CA 证书。
2. 访问 Viewer，输入用户名 `ai-browser` 和你配置的 Viewer 密码。
3. 登录后先进入 **AI Browser 管理与连接首页**：这里可以查看/复制 MCP Token、复制 Agent 的完整 MCP 配置，也可以手动重新生成 Token。
4. 点击“进入浏览器桌面”打开真实 Electron 窗口。你可以在这里登录网站、扫码或完成人工验证；Agent 通过 MCP 使用同一份浏览器会话。
5. 进入桌面后可使用 KasmVNC 的全屏功能。剪贴板、中文输入和部分系统快捷键依赖 HTTPS 安全上下文及浏览器授权。

### 2.2 Agent 通过 MCP 操作

Agent 使用：

`https://192.168.0.35:9235/mcp`

Agent 需要 **MCP Bearer Token** 和受信任的 CA 证书，不需要 Viewer 用户名或 Viewer 密码。

通用 MCP HTTP 配置示例（各客户端外层字段可能不同）：

```json
{
  "mcpServers": {
    "ai-browser": {
      "type": "http",
      "url": "https://192.168.0.35:9235/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_TOKEN>"
      }
    }
  }
}
```

连接前提：

- Agent 所在机器能够访问 NAS 的 TCP 9235。
- Agent 所用运行时信任本实例的 `ca.crt`。优先把 CA 安装到该机器的系统信任根，或按客户端支持的方式配置 CA 文件。
- 登录 Viewer 首页后，可以点“显示 Token”查看、点“复制 Token”或“复制 MCP 配置”。复制后的 JSON 可直接导入 MCP 客户端。
- MCP Token 必须作为秘密保存；不要写进仓库、普通提示词、截图或公开日志。
- 重新生成 Token 是**管理员主动操作**，需要确认；成功后旧 Token 立即失效，已连接的 Agent 会断开，必须更新配置并重新连接。
- 容器启动、重启、重建和镜像升级都不会自动轮换已有 MCP Token。
- 不要通过关闭 TLS 证书校验来“修复”连接。正确做法是信任本实例 CA。

如果 Agent 在 ChatGPT 云端或其他不在家庭 LAN/VPN 的云环境中，`192.168.0.35` 这个私有地址不能直接访问。当前部署没有公网隧道、反向代理或云端私网连接；本阶段不配置这些能力。

### 2.3 两种账号的职责

| 凭据 | 用户名 / 格式 | 用在哪里 | 谁需要 |
|---|---|---|---|
| Viewer Basic Auth | 用户名固定 `ai-browser`；密码可由文件/环境变量指定，否则首次随机生成 | `https://192.168.0.35:6083` | 人类登录 Viewer |
| MCP Bearer Token | 64 位十六进制随机字符串；可在 Viewer 首页查看或手动重新生成 | `https://192.168.0.35:9235/mcp` 的 Authorization Header | Agent / MCP 客户端 |
| TLS CA 证书 | `ca.crt` 公共证书 | 验证 Viewer 和 MCP 的 HTTPS 服务身份 | 人类设备和 Agent 运行时 |

**不要把 Viewer 密码当成 MCP Token，也不要把 CA 私钥交给 Agent。**

### 2.4 一个典型的工作流程

1. 在 Container Manager 中启动 `ai-browser-nas-test` 项目（如果它已经在运行，不需要重复启动）。
2. 人先打开 Viewer，在真实 Electron 浏览器里打开目标网站，完成账号登录、扫码、2FA 或人工确认。
3. 在局域网 Agent 客户端配置第 2.2 节的 MCP HTTP 入口，确保该客户端信任 `ca.crt`，然后重新打开一个 Agent 会话。
4. 让 Agent 使用 AI Browser 工具，例如 `browse_tabs` 列出标签页、`browse_navigate` 导航、`browse_get_tree` 读取页面语义结构、`browse_act` 点击或输入。
5. 人需要接管时直接回到同一个 Viewer；Agent 和人看到、操作的是同一套浏览器桌面与登录态。

停止容器不会主动删除 Profile，但容器停止期间 Agent 无法使用它。不要为了“清理环境”删除数据卷。

---

## 3. 在 DSM 里日常管理

### 3.1 打开项目和容器

DSM → **Container Manager**：

- 在“项目”里找到 `ai-browser-nas-test`。
- 在“容器”里找到 `ai-browser-synology-test`。
- 正常状态应为运行中；当前验收时 DSM 显示 `Up - 良好`。

### 3.2 常见操作

| 需要做什么 | 建议操作 |
|---|---|
| 正常使用 | 不需要打开 Container Manager；直接访问 Viewer 或让 Agent 连 MCP |
| 暂停使用 | 在 Container Manager 停止该容器 / 项目 |
| 恢复使用 | 启动该容器 / 项目 |
| 重启浏览器 | 重启该容器 |
| 看启动和运行错误 | 打开容器详情的日志页 |
| 看端口映射 | 容器详情 → 端口设置 |
| 看数据卷是否挂载 | 容器详情 → 卷设置，确认 `/data` |
| 更新软件 | 按第 8 节构建新镜像、导入新标签并重建容器 |

停止、启动和重启容器不会主动删除命名数据卷。**删除项目或容器时，尤其要留意 DSM 是否同时勾选“删除卷/数据”。不要删除当前数据卷。**

### 3.3 “Up - 良好”到底验证什么

`docker/healthcheck.cjs` 会在容器内部检查：

- 用保存的 Viewer 凭据访问内部 HTTPS Viewer `127.0.0.1:6080`；
- 用保存的 MCP Token 访问内部 MCP `127.0.0.1:9233/healthz`；
- 确认内部浏览器控制监听 `127.0.0.1:9223` 能建立 TCP 连接。

因此“良好”说明容器内关键服务都起来了，但**不等于**每一台客户端都已经信任 CA，也不等于某个 Agent 的外部 MCP 客户端配置一定正确。外部访问仍要检查 IP、端口、证书和凭据。

---

## 4. 凭据与 TLS 证书怎么取得

所有敏感文件都在容器的持久化目录 `/data` 中。

| 文件 | 用途 | 是否可以交给客户端 |
|---|---|---|
| `/data/tls/viewer-password` | Viewer Basic Auth 密码明文 | 只交给需要看桌面的管理员；按密码管理 |
| `/data/tls/kasmvnc-passwd` | KasmVNC 使用的密码哈希 | 不需要交付 |
| `/data/tls/ca.crt` | 本实例 TLS 根 CA 公共证书 | **可以安装到客户端信任库** |
| `/data/tls/ca.key` | 根 CA 私钥 | **绝不能导出给客户端或 Agent** |
| `/data/tls/server.crt` | 当前 NAS 地址对应的服务器证书 | 通常不需要单独交付 |
| `/data/tls/server.key` | HTTPS 服务器私钥 | **绝不能导出给客户端或 Agent** |
| `/data/auth/mcp-token` | MCP Bearer Token 明文 | 只交给需要连接此 MCP 的 Agent |
| `/data/auth/viewer-admin-token` | Viewer 管理页内部管理密钥 | **绝不交给 Agent、客户端或普通用户**；只由受 Basic Auth 保护的 Viewer 页面使用 |

这些秘密文件由启动脚本生成，权限为 `0600`；所在目录权限为 `0700`。数据卷不丢失时，容器重建和重启会沿用现有凭据和 CA。

### 4.1 Viewer 密码怎么设置

支持两种方式，**密码文件优先于环境变量**。两者都没有设置时，系统仅在首次启动时生成一个随机密码并持久化；后续重启和升级继续使用原密码。

**推荐：使用密码文件**

在 NAS 的项目目录旁创建一个仅管理员可访问的文件，例如 `project/secrets/viewer-password`，文件内容只写一行密码（至少 12 字节，不要换行）。在当前 Compose 中增加只读挂载：

```yaml
services:
  ai-browser:
    volumes:
      - ai-browser-data:/data
      - ./secrets/viewer-password:/run/secrets/viewer-password:ro
    environment:
      AI_BROWSER_VIEWER_PASSWORD_FILE: /run/secrets/viewer-password
```

文件必须可被容器内的 `node` 用户读取，但不要为了省事把密码文件放到所有 NAS 用户都可读的共享目录。

**替代：使用 Docker 环境变量**

在 Compose 的 environment 中设置 `AI_BROWSER_VIEWER_PASSWORD`，或在 Compose 项目的 `.env` 文件中设置同名变量。密码至少 12 字节且必须为单行。

环境变量配置方便，但可以通过 Docker inspect / Container Manager 项目配置查看，因此不如只读密码文件安全。不要把真实密码提交到 Git。

修改配置后，在 Container Manager 中更新/重建当前项目容器；保留原项目名和数据卷。启动脚本会同步更新 KasmVNC 的密码哈希，新的 Viewer 密码立即生效。若两种方式都设置，密码文件优先。

**两种方式都没设置时：**

首次生成的随机 Viewer 密码只在容器第一次初始化时打印到 Container Manager 的启动日志一次；后续重启不会再次打印。用户名固定为 `ai-browser`。你也可以在之后显式配置一个自选密码，再更新项目。

### 4.2 登录后管理 MCP Token

打开 `https://192.168.0.35:6083` 并通过 Viewer Basic Auth 登录后，首页的“Agent 连接配置”区域提供：

- 显示/隐藏当前 MCP Token；
- 复制 Token；
- 一键复制完整 MCP HTTP 配置 JSON；
- 手动“重新生成 Token”。

重新生成前会再次确认；确认后系统会同步更新持久 Token 文件和 Viewer 首页配置，关闭所有旧 MCP session，并立即拒绝旧 Token。刷新首页仍显示新 Token。**不会因为服务重启自动轮换。**

安全边界也分开了：Viewer 首页通过单独的 `/data/auth/viewer-admin-token` 内部密钥调用管理接口。这个密钥只注入已通过 Viewer Basic Auth 的管理页面，不会显示、不复制到 Agent JSON，也不会交给 Agent。Agent 即使持有 MCP Bearer Token，也**不能**自行轮换 MCP Token。具备 Viewer 登录权限的用户才拥有这项管理能力，所以 Viewer 密码应只交给可信管理员。

如果需要从命令行应急读取当前凭据（通常不需要）：

```bash
docker exec ai-browser-synology-test cat /data/tls/viewer-password
docker exec ai-browser-synology-test cat /data/auth/mcp-token
```

以上输出均为秘密，不能贴进聊天、工单或公开日志。

如果需要把公共 CA 证书取到当前目录：

```bash
docker cp ai-browser-synology-test:/data/tls/ca.crt ./ai-browser-ca.crt
```

只复制 `ca.crt`。不要复制 `ca.key`、`server.key` 或整个 `/data/tls` 目录到 Agent 机器。

### 4.3 安装 CA 证书

CA 证书可以从 Viewer 登录后的欢迎页面下载（`/ai-browser-ca.crt`），也可以按上节用 `docker cp` 取得。第一次访问页面时，如果浏览器因私有 CA 显示证书警告，需要先确认访问的确实是自家 NAS 的 `192.168.0.35`；更稳妥的交付方式是先用 `docker cp` 取得证书，再导入系统信任库。

- **macOS**：推荐使用 Chrome / Edge。打开“钥匙串访问”，选择“系统”钥匙串，导入 `ai-browser-ca.crt`；打开该证书的信任设置，将“使用此证书时”设为“始终信任”。使用系统级信任，不要只放在登录钥匙串却没有设置信任。之后重新打开浏览器。
- **Windows**：将证书导入“本地计算机 → 受信任的根证书颁发机构”，而不是仅导入当前用户的个人证书列表。
- **Debian / Ubuntu Linux**：将证书放入 `/usr/local/share/ca-certificates/ai-browser-ca.crt`，然后执行 `sudo update-ca-certificates`。Agent 若运行在另一个容器中，还需要让那个容器信任 CA；宿主机信任不会自动传进所有容器。

每个数据卷首次启动会生成自己的 CA。若误删数据卷后重新创建，新的 CA、Viewer 密码和 MCP Token 都会变化，旧客户端信任和旧 Agent 密钥需要重新配置。

---

## 5. 持久化数据：哪些东西不能丢

当前 Compose 将一个 Docker 命名卷挂载到容器 `/data`。卷名为：

`ai-browser-nas-test_ai-browser-data`

目录用途：

| 容器内路径 | 保存内容 | 丢失的后果 |
|---|---|---|
| `/data/user-data` | Electron 用户目录、浏览器 Profile、Cookie、网站登录态和本地设置 | 网站可能要求重新登录；浏览器状态丢失 |
| `/data/downloads` | 浏览器下载文件 | 下载文件丢失 |
| `/data/tls` | CA、服务器证书、私钥、Viewer 密码与 KasmVNC 密码哈希 | 客户端 CA 信任失效，Viewer 密码变化 |
| `/data/auth` | MCP Bearer Token 与 Viewer 内部管理密钥 | Agent 连接密钥或 Viewer 管理操作凭据失效；内部管理密钥不会交给 Agent |

### 重要的删除边界

- 删除容器但保留卷：可以用原数据重新创建容器。
- 删除 Compose 项目但保留卷：项目配置可能需要重新导入，但数据还在。
- 删除命名卷：浏览器资料、Cookie、下载、凭据和 CA 一起永久丢失。
- 删除镜像：通常只影响运行软件本体，不等于删除数据卷。
- 只备份 Compose 文件：**不算完整备份**。

不要运行 `docker compose down -v`，不要在 DSM 删除项目时勾选删除数据卷，也不要对 Docker 做会清理未使用卷的全局清理操作。

---

## 6. 当前 NAS Compose 配置逐项说明

当前 NAS 实例使用的是预先构建并导入的 ARM64 镜像，因此 NAS 的 Compose 文件使用 `image:`，而不是在 NAS 上现场编译源码。核心配置如下（只展示当前实例的结构，不含任何实际密码或 Token）：

```yaml
services:
  ai-browser:
    image: ai-browser:synology-nas-test-20261213
    container_name: ai-browser-synology-test
    restart: unless-stopped
    shm_size: 1gb
    ports:
      - "192.168.0.35:6083:6080"
      - "192.168.0.35:9235:9233"
    volumes:
      - ai-browser-data:/data
    environment:
      DISPLAY: ":1"
      SCREEN_WIDTH: "1600"
      SCREEN_HEIGHT: "1000"
      AI_BROWSER_GPU: "off"
      AI_BROWSER_SANDBOX: "0"
      AI_BROWSER_PUBLIC_HOST: "192.168.0.35"
      AI_BROWSER_USER_DATA: /data/user-data
      AI_BROWSER_DOWNLOAD_DIR: /data/downloads
      AI_BROWSER_PORT: "9223"
      AI_BROWSER_AGENT_NAME: ai-browser-synology-test
      AI_BROWSER_AGENT_SCOPE: ai-browser-synology-test
      AI_BROWSER_MCP_TRANSPORT: "http"
      AI_BROWSER_MCP_HTTP_PORT: "9233"
      AI_BROWSER_MCP_BIND_HOST: "0.0.0.0"
      AI_BROWSER_MCP_HOST_PORT: "9235"
      AI_BROWSER_MCP_TOKEN_FILE: /data/auth/mcp-token
      AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE: /data/auth/viewer-admin-token
      AI_BROWSER_VIEWER_HOST_PORT: "6083"
      AI_BROWSER_VIEWER_PASSWORD: ""
      AI_BROWSER_VIEWER_PASSWORD_FILE: ""
      AI_BROWSER_MCP_ALLOWED_HOSTS: ""
      AI_BROWSER_TLS_CERT_FILE: /data/tls/server.crt
      AI_BROWSER_TLS_KEY_FILE: /data/tls/server.key
    healthcheck:
      test: ["CMD", "node", "/app/docker/healthcheck.cjs"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 30s

volumes:
  ai-browser-data:
```

| 配置 | 当前值 | 含义 |
|---|---|---|
| `image` | `ai-browser:synology-nas-test-20261213` | NAS 上已导入的镜像标签；必须与 Container Manager 中的标签一致 |
| `container_name` | `ai-browser-synology-test` | 固定容器名，便于查日志和取凭据；当前只运行这一份实例以避免命名冲突 |
| `restart` | `unless-stopped` | NAS 重启后自动恢复，除非管理员主动停止 |
| `shm_size` | `1gb` | Chromium 共享内存空间 |
| `ports` | `192.168.0.35:6083:6080` 等 | 只绑定 NAS 的这个 LAN 地址和两个对外端口 |
| `volumes` | `ai-browser-data:/data` | 让浏览器 Profile、下载和密钥跨容器重建保留 |
| `AI_BROWSER_PUBLIC_HOST` | `192.168.0.35` | 证书 IP SAN 和 MCP Host 校验使用的 NAS 地址，必须和访问 URL 主机匹配 |
| `AI_BROWSER_GPU` | `off` | 当前容器不使用 GPU 直通，适合当前无 `/dev/dri` 的软件渲染环境 |
| `AI_BROWSER_SANDBOX` | `0` | 当前 NAS 容器配置显式关闭 Chromium OS sandbox；Electron 仍以非 root 用户运行，不能把它描述为 OS sandbox 已启用 |
| `AI_BROWSER_MCP_TRANSPORT` | `http` | Docker 环境启用 HTTPS Streamable HTTP MCP |
| `AI_BROWSER_MCP_HTTP_PORT` | `9233` | 容器内部 MCP HTTPS 端口 |
| `AI_BROWSER_MCP_HOST_PORT` | `9235` | NAS 对外 MCP 端口，必须与映射端口相同 |
| `AI_BROWSER_VIEWER_ADMIN_TOKEN_FILE` | `/data/auth/viewer-admin-token` | Viewer 管理页专用内部密钥；仅注入已登录页面，不给 Agent，也不放进 MCP JSON |
| `AI_BROWSER_VIEWER_HOST_PORT` | `6083` | Viewer 的 NAS 端口；用于精确限制仅允许该 Viewer Origin 调用 Token 管理接口 |
| `AI_BROWSER_VIEWER_PASSWORD` | 空 | 可选 Viewer 密码环境变量；不如密码文件安全 |
| `AI_BROWSER_VIEWER_PASSWORD_FILE` | 空 | 可选容器内密码文件路径；文件优先于环境变量 |
| `healthcheck` | `docker/healthcheck.cjs` | 容器内健康检查，不代替客户端完整验收 |

Dockerfile 已把 Tini 配为容器 PID 1；Compose 不要再加 `init: true`，否则会引入双 init。当前 GPU 固定关闭，NAS 不需要挂载 `/dev/dri`。

### 修改 NAS 地址时

若 NAS 的 LAN IP 从 `192.168.0.35` 改变，需要一起修改：

1. 两条 `ports` 左侧绑定地址；
2. `AI_BROWSER_PUBLIC_HOST`；
3. Agent MCP URL 和人类 Viewer URL。

保持原来的命名数据卷。重建容器后启动脚本会使用原 CA 重新生成匹配新 IP 的服务器证书；已有 CA 不变。修改后需要重新验证 HTTPS 证书和 MCP Host 校验。

若要修改端口，也必须同步调整端口映射与 `AI_BROWSER_MCP_HOST_PORT`。不要发布内部 `9223`。

---

## 7. 项目文件说明：改配置时应该看哪里

### 仓库根目录

| 文件 | 作用 | 一般什么时候看 / 改 |
|---|---|---|
| `Dockerfile` | 构建 Linux ARM64 / AMD64 镜像，安装 Electron、KasmVNC 和运行依赖 | 改容器系统依赖、KasmVNC 版本、镜像启动方式时 |
| `compose.yaml` | 开发/通用 Compose 模板，使用 `build:` 从当前项目源码构建 | 在可运行 Docker Compose 的主机上从源码部署或测试时 |
| `.env.example` | 通用 Compose 模板环境变量示例 | 新建本地 Compose 环境时参考；不要把秘密写入仓库 |
| `.dockerignore` | 控制 Docker 构建上下文，避免把测试、文档、node_modules 等无关内容复制进镜像 | 修改 Docker 构建输入时 |
| `package.json` / `package-lock.json` | Node 依赖、Electron 版本和脚本锁定 | 修改应用依赖时 |
| `examples/AGENT_INSTRUCTIONS.md` | Agent 使用 AI Browser 的行为和工具约定示例 | 配置 Agent 的操作原则时参考 |
| `examples/mcp-config.json` | 本机 stdio MCP 示例配置 | **不是**当前 NAS 远程 HTTPS MCP 配置；NAS Agent 配置看第 2.2 节 |

**注意：仓库根目录的 `compose.yaml` 是通用开发模板；当前 NAS 项目用的是 NAS 内单独保存的 `image:` 部署文件。不要把仓库的 `compose.yaml` 不经检查直接覆盖 NAS 的项目文件。**

### `docker/` 目录

| 文件 | 作用 |
|---|---|
| `docker/entrypoint.sh` | 容器入口，建立 D-Bus 会话后启动桌面运行脚本 |
| `docker/run-desktop.sh` | 容器主流程：生成/更新证书、准备 Viewer 页面、生成凭据、启动 KasmVNC、Openbox、Electron 和 MCP HTTPS 服务 |
| `docker/generate-certs.sh` | 首次生成持久 Root CA；每次启动为当前 NAS IP 生成服务器证书 |
| `docker/provision-viewer-auth.sh` | 按“密码文件 > 环境变量 > 已持久化密码 > 首次随机生成”的优先级设置 Viewer 密码，并同步 KasmVNC hash |
| `docker/provision-mcp-auth.sh` | 首次生成 256-bit MCP Bearer Token，并写入持久卷；重启不轮换 |\n| `docker/provision-viewer-admin-auth.sh` | 首次生成 Viewer 管理页内部密钥，持久化到 `/data/auth/viewer-admin-token`；不输出密钥 |
| `docker/render-viewer-config.cjs` | 将当前 MCP Token 和 MCP URL 注入运行时首页（写入临时目录，受 Viewer Basic Auth 保护） |
| `docker/kasmvnc.yaml` | KasmVNC 桌面分辨率、TLS、IME / 剪贴板等配置 |
| `docker/index.html` | 登录后的管理首页：显示/复制 MCP Token、复制配置、手动轮换、CA 下载和进入桌面 |
| `docker/patch-kasmvnc-viewer.cjs` | 对固定版本 KasmVNC Viewer 前端打补丁，支持双向剪贴板；补丁锚点不匹配时会失败退出 |
| `docker/healthcheck.cjs` | 用真实凭据探测 Viewer、MCP 和内部浏览器控制端口 |
| `docker/README.md` | Docker 目录入口文档，链接到本单机手册 |

### MCP 代码

| 文件 | 作用 |
|---|---|
| `src/main/mcp_server.js` | 注册和创建 AI Browser MCP 工具；Docker 环境按配置启动 HTTP 传输，普通本机默认仍可用 stdio |
| `src/main/mcp_http_transport.js` | HTTPS Streamable HTTP、MCP Bearer 校验、Viewer 内部管理员密钥校验、精确 Viewer Origin、手动 Token 轮换 API 和 MCP session 生命周期 |
| `src/shared/config.js` | 浏览器控制端口和主要运行时配置默认值 |

### NAS 实际部署目录

当前 File Station 中的部署位置：

```text
/volume1/docker/ai-browser-nas-test/
└── project/
    └── compose.yaml       # Container Manager 当前使用的 Compose 文件
```

项目父目录中还有本轮上传/测试时留下的旧模板和 TAR 文件；它们不是当前项目所引用的 Compose 文件。**当前实际生效的是上面的 `project/compose.yaml`，不要误改父目录中同名的旧文件。**

---

## 8. Docker 部署和镜像更新

当前 DS124 是 ARM64。建议在有 Docker Desktop / Buildx 的开发电脑上构建 ARM64 镜像，再导入群晖；不要让 4 GB RAM 的 NAS 承担大型源码镜像构建。

### 8.1 首次部署的完整顺序

本轮部署已经完成。以后需要在这台 NAS 上重建同一个单机实例时，按以下顺序操作：

1. 在开发电脑按 8.2 节从仓库构建 ARM64 镜像，并使用新版本标签导出 TAR。
2. 在开发电脑对**准备上传的 NAS Compose 文件**执行 `docker compose -f <NAS_COMPOSE_FILE> config --quiet`，检查 YAML / 环境变量语法（此命令只校验配置，不会启动容器；不要把仓库根目录的通用 `compose.yaml` 当成 NAS 部署文件直接使用）。
3. 通过 File Station 将 TAR 上传到 NAS 的临时目录。
4. 在 Container Manager → 映像 → 导入 → 从文件导入，导入 TAR；确认镜像标签和 Compose 的 `image:` 完全一致。
5. 在 File Station 确认目录 `/volume1/docker/ai-browser-nas-test/project` 存在。把第 6 节的 Compose 配置保存为该目录下的 `compose.yaml`。用本地编辑器生成文件再上传，避免在网页编辑器中意外改变 YAML 缩进。
6. 打开 Container Manager → 项目 → 创建，选择“使用现有 docker-compose.yml”，指向上面的 `project` 目录；项目名称使用 `ai-browser-nas-test`。
7. 启动项目，确认创建出的容器名为 `ai-browser-synology-test`，镜像标签正确，`/data` 挂载为命名卷。
8. 等待状态显示 `Up - 良好`，再按第 2 节打开 Viewer、按第 4 节安装 CA 和取凭据。

首次部署时会自动生成 Viewer 密码、MCP Token 和 Root CA，并保存到命名数据卷。后续只要保留原卷，重建容器就会沿用这些数据。

### 8.2 在开发电脑构建

在项目仓库根目录：

```bash
docker buildx build --platform linux/arm64 --load \
  -t ai-browser:synology-nas-test-YYYYMMDD .
```

把 `YYYYMMDD` 换成新的版本日期。不要覆盖旧标签，使用新标签更容易回滚。

确认平台和标签：

```bash
docker image inspect ai-browser:synology-nas-test-YYYYMMDD \
  --format '{{.Os}}/{{.Architecture}} {{.Id}}'

```

期望平台为 `linux/arm64`。然后导出：

```bash
docker save -o ai-browser-synology-nas-test-YYYYMMDD.tar \
  ai-browser:synology-nas-test-YYYYMMDD

shasum -a 256 ai-browser-synology-nas-test-YYYYMMDD.tar
```

将 TAR 上传到 NAS 的临时目录。

### 8.3 在 DSM 导入镜像 / 更新现有项目

1. 打开 Container Manager → **映像**。
2. 选择“导入” → 从文件导入，选刚上传的 TAR。
3. 等待导入完成，确认镜像标签正是上面构建时使用的新标签。
4. 在 File Station 编辑当前项目子目录的 `project/compose.yaml`，把 `image:` 改为新标签，并确认保留 `AI_BROWSER_VIEWER_HOST_PORT: "6083"`、原来的两个端口映射、服务名、容器名和 `ai-browser-data:/data`。密码 env 保持空值，除非你明确准备设置自定义密码。
5. 回到 Container Manager → 项目，选择**现有** `ai-browser-nas-test` 项目，使用该项目原来的 Compose 目录更新/重新创建容器；不要再次创建另一个项目，也不要换项目名。
6. 确认容器使用新镜像且状态为 `Up - 良好`，再打开 Viewer 和验证 MCP。
7. 登录 Viewer 后确认管理首页可显示/复制 Token、复制 MCP 配置，并能手动轮换；确认新 Token 可用后，才考虑清理旧镜像；不要删除数据卷。

更新镜像时，保留原来的 `ai-browser-data:/data` 声明和 Compose 项目名。不要创建一个新项目名来“升级”，否则 Compose 可能创建另一个名字空间的数据卷，让浏览器看起来像全新安装。

### 8.4 本轮已经部署的镜像

本次新交互镜像构建记录：

- 当前已部署标签：`ai-browser:synology-nas-test-20261213`。
- 新版 UX 标签：`ai-browser:synology-nas-ux-20261213-r1`。
- 新版平台：`linux/arm64`。
- 新版镜像 ID：`sha256:2f1fb048cb784203f409880422e3f3f5e0b448c7e9cc51a2f39c96d4fdeb131b`。
- 新版 TAR：`/tmp/ai-browser-synology-nas-ux-20261213-r1.tar`（开发机临时路径，导入前需上传到 NAS）。
- 新版 TAR SHA-256：`0db833208d19fd470ea294cf0a1e125189badcc19a61eff6fc934fee6ba1e522`。
- 新版 NAS Compose：`/tmp/compose-nas-ux-r1.yaml`；SHA-256：`5a08573bf37bc71ec232f26062c01970025820a052c58de747997c625a9d087b`。

新版镜像已通过 `docker build --platform linux/arm64` 构建，Compose 语法检查通过，全量 **124 个 Vitest 文件、2125 个测试**通过。独立临时容器真实启动时，日志确认 Viewer 密码、MCP Token、Viewer 内部管理密钥初始化，KasmVNC、Electron、MCP HTTPS 和 Viewer 运行时首页均启动；Viewer 6084 和 MCP 9236 测试端口可连接。临时容器和数据卷已删除。由于平台安全检查阻止了读取临时真实密钥做外部 HTTP 登录/轮换探测，该部分不记为已验证。**群晖尚未导入该镜像，正式实例仍运行旧版，不能把新交互记为已上线。**

---

## 9. 备份与恢复

完整备份至少要包括：

1. 当前生效的 `project/compose.yaml`；
2. Docker 命名卷 `ai-browser-nas-test_ai-browser-data` 的全部内容。

命名卷中有 Cookie、下载、CA 私钥、服务器私钥、Viewer 密码、MCP Token 和 Viewer 内部管理密钥，备份文件必须当作敏感数据保管，不要放到公开共享目录。

### 9.1 备份步骤（NAS SSH）

建议在维护窗口中停止容器，保证浏览器 Profile 和数据库文件不会在备份中途变化。先确认实际卷名（Compose 默认按项目名加前缀）：

```bash
docker volume ls --filter label=com.docker.compose.project=ai-browser-nas-test
```

如果列表中的卷名不是下文的默认名称，请将下面的 `VOLUME` 改成列表里实际的完整卷名；不要创建一个新卷来代替旧卷：

```bash
sudo -i
VOLUME=ai-browser-nas-test_ai-browser-data
BACKUP_DIR=/volume1/docker/ai-browser-nas-test/backups
mkdir -p "$BACKUP_DIR"
MOUNT="$(docker volume inspect -f '{{.Mountpoint}}' "$VOLUME")"
docker stop ai-browser-synology-test
tar -czpf "$BACKUP_DIR/ai-browser-data-$(date +%F).tar.gz" -C "$MOUNT" .
tar -tzf "$BACKUP_DIR/ai-browser-data-$(date +%F).tar.gz" | head
cp /volume1/docker/ai-browser-nas-test/project/compose.yaml "$BACKUP_DIR/compose.yaml"
```

执行前先在 Container Manager 停止容器；备份完成后再启动。将 Compose 文件也复制进备份目录。备份完成后保护归档权限，并另存到 NAS 之外的可信位置。

### 9.2 恢复步骤

恢复前先把当前卷再备份一份。确认备份文件完整、卷名正确，然后执行：

```bash
sudo -i
VOLUME=ai-browser-nas-test_ai-browser-data
BACKUP=/volume1/docker/ai-browser-nas-test/backups/ai-browser-data-YYYY-MM-DD.tar.gz
MOUNT="$(docker volume inspect -f '{{.Mountpoint}}' "$VOLUME")"
docker stop ai-browser-synology-test
tar -xzpf "$BACKUP" -C "$MOUNT"
docker start ai-browser-synology-test
```

将备份文件名换成真实文件名；如果实际卷名不同，也要同步替换。不要在容器运行时覆盖 `user-data`，不要误解压到项目目录而不是卷挂载点。

恢复成功后检查 `Up - 良好`、Viewer 登录和 Agent MCP 连接。因为恢复的是原卷，原有 CA、Viewer 密码和 MCP Token 应当一并恢复。

> 以上是基于 Docker named volume 的手动备份流程；当前没有在 DSM 上配置自动备份任务，也没有完成自动恢复演练。不要把“手动备份命令已写入文档”误认为已启用自动备份。

---

## 10. 常见问题排查

| 现象 | 原因 / 处理 |
|---|---|
| 打开 `http://192.168.0.35:6083` 失败或空白 | Viewer 强制 HTTPS。请使用 `https://192.168.0.35:6083`。 |
| 打开 Viewer 弹出账号密码框 | 正常的 Basic Auth。用户名是 `ai-browser`，密码从 `/data/tls/viewer-password` 取得，不是 DSM 密码。 |
| 浏览器显示证书不受信任 | 将本实例 `/data/tls/ca.crt` 安装到客户端信任根，再重启浏览器。不要把证书警告和账号密码混为一谈。 |
| 页面可以连接但返回 HTTP 401 | 未提供或提供了错误的 Basic Auth / Bearer Token。匿名探测返回 401 是预期的安全行为。Viewer 密码可按第 4.1 节从文件/环境变量配置，MCP Token 登录后在首页查看。 |
| MCP 返回 HTTP 401 | 检查 Authorization 是否为 `Bearer <MCP_TOKEN>`，并确认没有复制多余空格或换行；如果刚刚手动轮换过，必须重新复制首页上的新配置并重连 Agent。 |
| MCP 返回 HTTP 403 `invalid_host` | URL 的 Host 和端口要与 `AI_BROWSER_PUBLIC_HOST`、`AI_BROWSER_MCP_HOST_PORT` 对应；端口变化时要同步修改 Compose。 |
| TCP 连接被拒绝 | 检查项目是否启动、容器状态、端口映射和 NAS 防火墙。 |
| 容器启动后反复重启 / 不健康 | 查看 Container Manager 容器日志；检查镜像架构、数据卷是否挂载、证书/凭据文件和端口是否正确。 |
| Viewer 能打开但剪贴板/快捷键不完整 | 先确认 CA 已安装并且浏览器显示安全上下文；再检查剪贴板权限，进入全屏后重试。 |
| 重建后浏览器像新装的一样 | 通常是 Compose 项目名或 named volume 改了，导致挂载了一个新卷。恢复原项目名和原卷，不要在新卷里继续登录积累数据。 |

### 10.1 端口与认证检查

从局域网电脑执行：

```bash
nc -vz 192.168.0.35 6083
nc -vz 192.168.0.35 9235
nc -vz 192.168.0.35 9223
```

预期：

- 6083、9235：TCP 可连接；
- 9223：连接被拒绝或不可达，这是正确的安全边界。

不带凭据访问：

- `https://192.168.0.35:6083/` 返回 HTTP 401 Basic Auth challenge；
- `https://192.168.0.35:9235/healthz` 返回 HTTP 401 Bearer challenge。

这两个 401 表示服务在要求认证，不代表网络不通。还要用真实凭据完成登录/MCP initialize 才算客户端验收通过。

---

## 11. 当前明确不做的事情

为了控制维护复杂度，当前阶段保持简单：

- 不增加第二个或更多 Worker；
- 不做一个 Agent 一个容器的自动扩容流程；
- 不建设集群、调度器、控制平面或 Worker 池；
- 不配置公网 Tunnel、路由器端口转发或公网反向代理；
- 不把 Viewer Basic Auth 改成无密码；
- 不公开内部 9223 控制 WebSocket；
- 不把多个不互信 Agent 当作相互隔离的租户。

**一个容器就是一个共享的 Electron 桌面和浏览器 Profile。** 连接这个实例的 Agent 会共享该实例的桌面、网站登录态、Cookie 和下载空间；不要把它当成 VM 级隔离。只允许自己信任的 Agent 使用这个 MCP Token。

未来若确实需要扩展，再单独评估隔离需求；当前不需要为未来的集群增加额外复杂度。

---

## 12. 一页速查

| 项目 | 当前值 |
|---|---|
| NAS 管理地址 | `http://192.168.0.35:5000` |
| 人类 Viewer | `https://192.168.0.35:6083` |
| Viewer 用户名 | `ai-browser` |
| Viewer 密码设置 | 优先只读密码文件，其次环境变量；否则首次随机生成一次 |
| Agent MCP 地址 | `https://192.168.0.35:9235/mcp` |
| MCP Token 管理 | 登录 Viewer 首页查看 / 复制 / 手动重新生成；文件路径仅作运维应急 |
| 公共 CA 证书 | `/data/tls/ca.crt` |
| CA 私钥 | `/data/tls/ca.key`（严禁外发） |
| 项目名 | `ai-browser-nas-test` |
| 容器名 | `ai-browser-synology-test` |
| 当前已部署镜像 | `ai-browser:synology-nas-test-20261213` |
| 新版交互镜像（尚未导入 NAS） | `ai-browser:synology-nas-ux-20261213-r1` |
| 数据卷 | `ai-browser-nas-test_ai-browser-data` |
| NAS Compose 文件 | `/volume1/docker/ai-browser-nas-test/project/compose.yaml` |
| Viewer 映射 | NAS 6083 → 容器 6080 |
| MCP 映射 | NAS 9235 → 容器 9233 |
| 内部控制 WS | 9223，不发布 |

最后的操作原则：**改镜像不动数据卷；改 Compose 先备份；停容器不删卷；密码、MCP Token 和 Viewer 管理密钥不进代码仓库；只把公共 CA 交给客户端，永远不交付 CA 私钥或内部管理密钥。**
