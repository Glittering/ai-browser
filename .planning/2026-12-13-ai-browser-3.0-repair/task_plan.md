# AI Browser 3.0.0 修复计划

## 目标与不可变边界

目标：修复运行实例误连接、点击动作语义绕过、MCP 参数误路由和上传回执语义不准确问题。

权威基线：
- 仓库：`/Users/Zhuanz/Documents/trae_projects/ai-browser-3.0-repair`
- 版本：3.0.0
- 起始 commit：`6c6032712780b4d6c1ef5fce8489eb51a96be7ca`
- 分支：`fix/3.0-runtime-click-semantics-20261213`

边界：
- 不修改原工作区 `ai-browser`。
- 不修改 2.9.5 工作区 `ai-browser-element-pipeline`。
- 不重写 PageManager，不增加第二套 hit test，不加点击重试，不添加 DSM 专用逻辑。
- 每个问题先写测试并证明 RED，再写最小实现。
- Trae 只承担定向代码实现/审查；架构与验收由主控流程负责。

## 阶段与门禁

| 阶段 | 内容 | 状态 | 通过条件 |
|---|---|---|---|
| 0 | 隔离 worktree、记录版本/HEAD、完整测试基线、规划文件 | complete | 116 files / 2081 tests 全绿；原工作区与 2.9.5 不变 |
| 1 | Runtime identity handshake | complete | MCP/CLI 双向握手；错误或旧身份客户端无业务 RPC 权限 |
| 2 | 统一 click 契约（含 URL click 旁路） | complete | blocked/target_missing/unavailable/partial 不触发 preload；URL 只解析不执行；身份竞态被阻断 |
| 3 | MCP 参数 fail-fast 校验 | complete | schema 驱动；缺失/非法参数在 WS 前拒绝 |
| 4 | 上传文件选择回执语义澄清 | complete | CDP/frame 统一 receipt，兼容旧字段 |
| 5 | 完整回归、E2E、独立代码审查 | complete | 118 files / 2129 tests；4 组 E2E 184/184；独立审查发现全部 P1/P2 均已修复并回归 |

## 阶段 1：运行身份

先测试后实现。需明确服务端如何返回可信 Runtime Identity、客户端如何验证并阻止业务 RPC。版本与协议不兼容时 fail-closed；不要因端口开着就接入未知实例。构建标识必须来自运行中的应用构建，不能只是 MCP 进程自报。

测试范围：`tests/test_mcp_ws.js`、`tests/test_ws_handlers.js`，必要时新增 `tests/test_runtime_identity.js` / `tests/test_ensure_running.js`。

## 阶段 2：点击契约

点击所有入口必须归一：
- 普通目标 click；
- URL 定位 click；
- 顶层 / OOPIF；
- Ready closed / view identity changed；
- 命中失败；
- CDP 指针事件部分派发。

定义显式结果：`dispatched`、`blocked`、`target_missing`、`unavailable_before_dispatch`、`partial_or_unknown`。不允许把这些情况压成 null 后走合成点击。默认 click trusted-only。URL resolver 只解析目标，不直接执行 `.click()`；安全可定位后交给同一受信指针路径，否则明确失败。

重点测试：`tests/test_page_manager.js`、`tests/test_hit_point.js`、`tests/test_effect_state.js`，E2E 候选 `e2e/cdp_input_regress.mjs`、`e2e/oopif_multi_iframe.mjs`、`e2e/interact_ws.cjs`。

## 阶段 3：MCP 参数

优先复用 `MCP_TOOLS` schema 作为单一事实来源；先评估已安装 SDK 是否可复用 schema validator，避免自造大引擎。首个修复至少保证缺失/非法 `browse_network.operation` 在任何 WS 调用前被拒绝。测试覆盖合法 enum 与非法值。

测试：`tests/test_mcp_tools.js`、`tests/test_mcp_forwarding.js`、MCP call-handler 测试。

## 阶段 4：上传语义

`DOM.setFileInputFiles` 的成功只表示文件进入 HTML input。保持现有字段向后兼容，新增明确的 file-selection receipt / 文档；不得宣称业务队列或服务器持久化成功。测试：PageManager upload 测试、`tests/test_upload_guard.js`、`e2e/upload_ws.cjs`。

## 每个阶段的执行规程

1. 重读本文件、`findings.md`、`progress.md`。
2. 校验 worktree、分支、HEAD、版本、工作区。
3. 只新增/改测试，运行对应测试，要求按预期失败（RED）。
4. 检查失败断言是否确实对应目标 bug。
5. 实现最小改动；只允许计划中的文件。
6. 目标测试 GREEN；相关测试组 GREEN。
7. 更新 `findings.md` 和 `progress.md`。
8. 检查 diff、测试命令、意外变更后才开始下一阶段。

任何基础身份/版本/文件范围偏离，立即停止该 Agent 任务并重新校准。

## 最终验收

最终执行结果：完整单测 118 files / 2129 tests 全绿；隔离 Electron E2E：upload 18、interact 31、contract 10、richtext 125，合计 184 PASS / 0 FAIL。独立审查发现的上传重复选择、build_id 依赖遗漏、hello 半初始化/重复 hello 身份污染、hover 后遮挡点击均已修复并增加 RED/GREEN 测试。修复提交 9d9b9f5 已 fast-forward 合入本地 main；未推送远端，当前运行中的 3.0 进程未重启。


- 3.0.0 runtime identity 严格匹配；错误实例不得被业务调用。
- 所有 click 入口同一 trusted-only 契约；遮挡、目标失效、未开始派发失败、部分派发 unknown；绝不自动合成点击或重复点击。
- MCP 非法参数 fail-fast。
- 上传回执准确区分文件选择与业务提交。
- 全量 npm test、目标 E2E 全绿。
- 无无关文件改动、无新增未解释 skip、无未解决回归。
- 保留完整执行记录和最终 diff 审查结论。
