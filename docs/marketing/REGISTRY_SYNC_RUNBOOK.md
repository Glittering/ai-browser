# REGISTRY_SYNC_RUNBOOK — MCP Registry 同步操作手册

> **正常发版优先使用仓库根目录的 `node scripts/release.cjs patch`（或 minor / major）。**
> 该脚本会同步提升 `package.json`、`package-lock.json`、`server.json` 和源码版本，
> 随后依次执行 GitHub Release、`npm publish`、等待 npm 索引、`mcp-publisher publish`，
> 因此 npm 包说明读取 `package.json`，MCP Registry 说明读取 `server.json`，会在同一次
> 正常发版中一起更新。发布摘要必须显示 `npm publish` 和 `mcp registry` 均已完成。
>
> **重要边界：这不是 GitHub Actions 自动发版。** 只有 Agent/维护者实际运行完整的
> `scripts/release.cjs` 发版脚本时，MCP Registry 才会随发版同步；单独执行
> `npm publish`、只推 Git tag，或只修改 GitHub 上的 `server.json` 都不会自动更新另一个平台。
>
> 本文以下步骤是**异常补救手册**：仅当完整发版脚本报告 MCP Registry 未完成，或有人绕过
> 发版脚本单独发布 npm 时使用。历史上曾发生 Registry 落后 npm 的问题（2026-10-21
> latest 曾停在 1.2.2，而 npm 已是 2.1.1），所以每次发版后仍要核对两端版本和说明。

## 网络约束（本机）

- `github.com`（网站主机）直连会被断：`POST https://github.com/login/device/code` 报
  `unexpected EOF` → **`mcp-publisher login github` 的默认设备流在本机不可用**。
- `registry.modelcontextprotocol.io`、`api.github.com`（gh CLI 走这里）均可达。
- 解法：跳过设备流，用 `-token` 直接传 GitHub token（gh CLI 的 OAuth token 即可，
  账号 Glittering，scope 含 repo；registry 只需用它调 `/user` 验证 namespace 归属）。

## 异常补救步骤（约 2 分钟）

### 情况 A：完整发版脚本已发布 npm，但 MCP Registry 未完成

先确认 npm 版本已索引，且仓库当前 `server.json` 的顶层 `version`、`packages[0].version` 与 npm 版本一致。正常的 `release.cjs` 已经写好这两处，无需再手工 bump；如果不一致，先修正并提交清单，再继续。

### 情况 B：有人绕过发版脚本，单独执行了 npm publish

先把 `server.json` 的顶层 `version` 和 `packages[0].version` 都改成 npm 上已发布的版本，并确认描述与 `package.json` 一致；提交后再运行以下发布步骤。

```bash
# 0. 前置：npm 新版已经发布且可被 registry.npmjs.org 查询（npm view @glittering0717/ai-browser dist-tags 确认 latest）
#    如果是完整 release.cjs 发版失败在 MCP 阶段，server.json 版本通常已由脚本同步好。
# 1. 拿 publisher 二进制（curl 直连 GitHub Releases 会超时，用 gh）
gh release download --repo modelcontextprotocol/registry \
  --pattern 'mcp-publisher_darwin_arm64*' --dir /tmp/mcp-pub --clobber
cd /tmp/mcp-pub && tar xzf mcp-publisher_darwin_arm64.tar.gz && chmod +x mcp-publisher

# 2. 仅在情况 B（绕过 release.cjs 单独发 npm）时手动升级 server.json：顶层 version 和 packages[0].version 都改成 npm 版本号。
#    两种情况都要校验 package.json 的 mcpName == server.json 的 name（io.github.Glittering/ai-browser），
#    并确认 package.json.description 与 server.json.description 完全一致。

# 3. 登录（token 只经内存/环境变量传递，不落盘）
cd <仓库根目录>
/tmp/mcp-pub/mcp-publisher login github -token "$(gh auth token)"

# 4. 校验 + 发布（必须在仓库根目录跑，server.json 在当前目录查找）
/tmp/mcp-pub/mcp-publisher validate
/tmp/mcp-pub/mcp-publisher publish

# 5. 复核（注意 serverName 里的斜杠要 URL 编码成 %2F，否则 404）
curl -s "https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Glittering%2Fai-browser/versions" \
  | python3 -c "import json,sys; [print(v['server']['version'], v['_meta']['io.modelcontextprotocol.registry/official']['isLatest']) for v in json.load(sys.stdin)['servers']]"
```

## 注意事项

- **server.json 两处 version 都要改**（顶层 + packages[0].version），漏改 packages 里的会发布失败或版本不一致。
- 登录态保存在 `~/.config/mcp-publisher/token.json`（旧版在 `~/.mcp-publisher/`，新版搬家了，二进制里有 hint）。
- registry 上旧版本保留 active 状态（isLatest 自动切到新版），不需要手动下架。
- 验证接口 `GET /v0.1/servers/{name}/versions`，`{name}` 含斜杠必须 `%2F` 编码；`?search=` 列表接口对本项目名返回空，别用它判断。
- `mcp-publisher` npm 上有个同名无关包（描述是俄语的"通用 MCP"），**不要装**；官方只有 GitHub Releases 二进制。
- 若 token 过期/失效：重新跑第 3 步即可（`gh auth status` 先确认 gh 登录态）。

## 当前自动化边界

- 本地完整发版脚本 `scripts/release.cjs` 已串联 npm 与 MCP Registry 发布；这是当前正常发版入口。
- GitHub Actions 目前只有 CI 测试工作流，没有 tag 触发的自动发布工作流。不要把“本地 release 脚本自动串联”误认为“只要 push 就会自动发布”。
- `mcp-publisher` 必须已安装在 `release.cjs` 能找到的位置，且 GitHub 登录凭证有效；否则脚本会将 `mcp registry` 标为未完成并以非零状态退出，不能当作完整发版成功。
- 若未来希望“只推 tag 就发布”，可以另行设计 GitHub Actions OIDC 工作流；这与当前本地发版脚本是两种不同机制。
