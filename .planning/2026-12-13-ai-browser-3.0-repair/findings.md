# Findings — AI Browser 3.0.0 修复

## 权威事实

- 起始 commit：`6c6032712780b4d6c1ef5fce8489eb51a96be7ca`
- 目标包版本：3.0.0
- 主工作区：`/Users/Zhuanz/Documents/trae_projects/ai-browser`，只读作为基线；不可在此开发。
- 实验工作区：`ai-browser-element-pipeline`，版本 2.9.5；不作为本轮基线。
- 本轮隔离工作区：`/Users/Zhuanz/Documents/trae_projects/ai-browser-3.0-repair`。

## 已核实的点击问题（3.0.0）

- `src/main/page_manager.js` 的 `_executeActionInner` click 主路径调用 `_targetAwareGate` / `_cdpPointerTarget`，但 gated closed、pointer null 或异常后仍可能继续到 `_executeViaPreload`。
- `_cdpPointerTarget` 命中检测失败时返回 null，原注释明确交给 preload `focus()+click()` 兜底。
- 点击 dispatch 序列是 mouseMoved → mousePressed → mouseReleased；中间事件成功后下一步失败必须作为 partial/unknown 处理，不能盲目重来。
- URL 点击分支绕过普通点击闸门：`_resolveClickByUrl` 找到链接后执行 `best.focus(); best.click()`，现有 ER10B-PM-27 锁定了零 Input 的 legacy 成功路径。
- 现有 tests 中 PM-21 / PM-23 / PM-24 / PM-47 具有旧 fallback 预期；需先重写测试契约。
- OOPIF PM-OOPIF-3 已验证子帧真实输入不可用时拒绝合成点击，应保留并统一到全局契约。
- 已有 Shadow DOM hit test、`data-ai-id`、ref epoch 和 effect_state，不重复建设。

## 运行身份问题

- `scripts/ensure_running.cjs` 当前在端口可连接时就返回 running。
- MCP `ui.hello` 当前携带 label/auto_workspace/key/scope/profile，没有 runtime version/build/protocol/root identity，也没有完成版本校验的握手回执。
- 必须区分“Agent 自报身份”和“浏览器运行实例真实身份”；服务端返回的 runtime identity 只能来自正在运行的浏览器进程构建。

## MCP 参数问题

- `browse_network` schema 要求 operation enum list/get/clear/configure。
- `src/main/mcp_server.js` 当前缺运行时 preflight；未知/缺失 operation 可能误入 network_get。
- 必须在调用 WS 之前拒绝；不要将 schema 和运行时规则维护成两套事实。

## 上传语义

- `DOM.setFileInputFiles` + input.files 回读只证明文件选择已进入 HTML input，不证明网站上传队列/服务器提交完成。
- 兼容既有返回字段；新增明确字段与说明，不得虚报服务端完成。

## 阶段 1 — Runtime identity handshake（完成）

- `src/shared/runtime_identity.cjs` 计算版本、关键源码内容 SHA256 build_id、协议版本、appRoot/userData path 的 opaque hash 与 instance pid/start time。
- 服务端 `ui.hello` 先校验身份再创建 Agent group；缺少身份或不匹配后将连接置为拒绝态，后续业务 RPC 直接失败。裸 WS（不声明 ui.hello）仍保留 E2E/debug 兼容。
- MCP 与 CLI `call/ensure/status` 都先验证运行实例；连接握手不通过时不发送业务 RPC。
- 红测覆盖新客户端连错版本、旧服务端不返回 runtime、新服务端拒绝旧客户端缺少 runtime_expectation。
- 关键位置：`ws_server.js` `applyHello` 与请求分发边界；`mcp_ws.js` `performHello`；`cli_call.cjs` `rpcCall`。

## 阶段 2 — Click dispatch contract（完成）

- `_executeActionInner` click 分支改为 trusted-only；任何 gate closed / preparation failure / blocked / missing / unavailable / partial 状态均终止，不调用 preload。
- `_resolveClickByUrl` 只解析唯一链接目标表达式，不执行 focus/click；统一交给 `_cdpPointerTarget`。Shadow DOM hit test 复用 `hitTestElementExpr`。
- `_cdpPointerTarget` 捕获并固定 webContents/debugger 身份；派发前和每个输入事件之间复核 tab/view identity，避免旧坐标进入替换后的 webContents。输入开始后实例变化返回 unknown。
- `effect_state` 优先使用机器可读 `click_outcome`：blocked/missing/unavailable=none；partial/unknown=unknown/verify_first。
- 旧 PM/ER 测试已更新；新增 URL resolver 无副作用、URL 歧义、遮挡零派发、partial dispatch no retry、view identity replacement tests。

## 当前测试记录

- 初始隔离 worktree 全量基线：116 files / 2081 tests passed，约 28.6s。
- 阶段 1 + 2 联合相关回归：7 files / 408 tests passed。
- `npm test` 的 pretest 会生成图标；测试后检查过无图标脏改。

## 最终补充根因与验收

最后一轮调用点审查又发现两个内部边界：

1. _inputViaCdp(view, aiId, text, tabId, ...) 曾将参数误写为自由变量 tid；异常被空 catch 吞掉，受信 focus click 未执行，键盘输入却继续。已修正为 tabId，并要求 focusOutcome 为 dispatched 才能继续输入；否则停止键盘事件，partial 返回 verify_first。
2. _canCdp 曾仅确认 debugger.isAttached 方法存在，没有调用它。已修正为检查真实附着状态；未附着时在 frame 查找、坐标解析和 Input 前 fail-closed。两条新增测试覆盖 helper 和 dispatcher。

最终结果：
- 完整 npm test：118 files / 2119 tests passed。
- upload E2E：18/18；interact E2E：31/31；contract E2E：10/10；richtext E2E：125/125。
- E2E 总计 184/184；richtext 在最终 _canCdp 修复后重新跑过，exit code 0。
- git diff --check 通过，无诊断字符串残留。
- 自建端口 65432–65438 均已释放，所有本轮临时 userData profile 已删除。
- 原 3.0 main 工作区保持 clean；2.9.5 实验工作区既有未提交改动未触碰。
- 修复留在隔离分支，尚未 commit / merge。

## Independent code review — 2026-12-14 (all findings closed)

本轮以独立审查顺序重新检查协议、状态转换和副作用边界，没有只按既有测试列表验收。

### Findings and fixes

1. **P1 — uncertain upload could trigger a second file selection**: after CDP DOM.setFileInputFiles had been issued, a lost acknowledgement or failed input.files readback caused fallback to frame injection, potentially dispatching a second change event and duplicate application upload. Now only a proven no-op before file selection (top-level input not found) can use the frame path. Any attempted but uncertain selection returns selection_outcome=unknown, upload_completion=unverified, retry=verify_first. Frame injection exceptions and empty receipts are also unknown. Added tests cover CDP ACK loss, empty readback, frame ACK loss/empty receipt, and no second selection.

2. **P2 — runtime build_id omitted transitive dependencies**: the original manual list missed files such as src/shared/profile.cjs. It now recursively hashes every file under src/scripts/bin/skills, using sorted relative paths and file contents; symlinks fail closed. A change to any nested module changes build_id. Tests verify coverage and deep-file changes. The current source package tree contains 121 files; build fingerprint computation measured about 14ms. npm pack --dry-run lists 130 package files and includes runtime_identity, MCP validator, PageManager, WS server and CLI.

3. **P1 — first hello with valid runtime but invalid profile could be ignored by legacy notification clients**: server now keeps that connection fail-closed until a later valid hello succeeds. Added id-less notification test proving subsequent business RPC is blocked.

4. **P1 — failed repeated hello could mutate an already accepted identity**: an invalid-profile re-hello previously overwrote clientName/groupKey/groupScope before returning failure; next page action could route to an Injected Agent workspace. applyHello now derives candidate values, validates profile, resolves/creates the group, and only then atomically commits connection identity. Invalid profile, profile_locked or group creation failure does not partially update the accepted identity. A regression test observes the subsequent automatic workspace route.

5. **P1 — mouseMoved can itself show an overlay before mousePressed**: after the initial hit test, mouseMoved can trigger hover handlers, overlays or layout changes. The pointer path now re-runs the same Shadow DOM-aware hit test after mouseMoved and immediately before mousePressed. If the target no longer owns the pointer, it returns partial_or_unknown and sends no press/release. Added event-sequence test and updated the existing fast-path fixture.

6. **P2 — MCP static test had incorrect regex escaping**: corrected the preflight test to check the literal wsClient.call string before the switch.

7. **P2 — effect_state relied on fallback classification for uncertain upload**: selection_outcome=unknown now explicitly maps to EFFECT_UNKNOWN / verify_first, independent of error prose.

### Final validation after independent review

- npm test -- --run: 118 files / 2129 tests passed.
- 13 core files regression: 479 / 479 passed.
- Isolated Electron E2E: upload 18/18, interact 31/31, contract 10/10, richtext 125/125; total 184/184.
- Final richtext E2E after click/upload/build-id changes: 125/125, exit code 0. The only subsequent code change made repeated ui.hello identity commit atomic; the hello path is covered by the full test suite and 13-file regression.
- npm pack --dry-run succeeded; 130 package entries include all required runtime helpers and entrypoints.
- git diff --check passed; no diagnostic strings remain.
- E2E ports 65439–65442 are free; dedicated profiles were removed.
- Original 3.0 main worktree remains clean. Pre-existing changes in the 2.9.5 experiment worktree were not touched.
- Commit 9d9b9f5 (fix: harden runtime identity and trusted browser actions) was fast-forward merged into local main. It is not pushed to origin, and the live 3.0 process was not restarted.

## Review verdict

**Merge-ready.** This branch has passed the independent review and final verification, but merge is intentionally kept separate so the live 3.0 runtime and ongoing 2.9.5 parallel experiment are not modified without a distinct merge step.
