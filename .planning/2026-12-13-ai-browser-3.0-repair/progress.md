# Progress

## 2026-12-13 — 开始 3.0.0 修复

- [x] 只读核验 3.0 主线 commit、版本与原工作区状态。
- [x] 建立隔离 worktree：branch `fix/3.0-runtime-click-semantics-20261213`，起始 commit `6c6032712780b4d6c1ef5fce8489eb51a96be7ca`。
- [x] 原始主工作区与 2.9.5 实验工作区保持不动。
- [x] 创建本次独立 `.planning` 文件，建立记忆校准锚点。
- [x] 隔离 worktree 全量测试基线：116 files / 2081 tests 全绿，28.6s。
- [x] 阶段 1 首条红测：wrong-version runtime 仍能执行业务 RPC，测试按预期失败（客户端发 notification、服务端未核验身份）。
- [x] 阶段 1：运行身份握手 RED → GREEN；MCP/CLI/服务端双向运行时校验；相关回归 89/89，之后身份+点击联合回归 408/408。
- [x] 阶段 2：点击统一契约 RED → GREEN；旧 fallback 与 URL `.click()` 旁路删除；视图身份竞态封锁；点击相关回归 319/319 核心文件（之后联合回归包含同范围 408/408）。
- [x] 阶段 3：MCP 参数 RED → GREEN；schema-driven preflight 在 WS 前 fail-fast。
- [x] 阶段 4：上传语义修正；CDP/frame 统一 file-selection receipt。
- [x] 阶段 5：全量回归、E2E、最终审查；118 files / 2119 tests，4 组 E2E / 184 PASS / 0 FAIL。

## 最终执行记录

- 完整单测最终结果：118 files / 2119 tests passed。
- 隔离 Electron E2E：upload 18/18、interact 31/31、contract 10/10、richtext 125/125；合计 184/184。
- 最后一轮代码审查补上了两个内部缺口：_inputViaCdp 的 tid 自由变量错误与 _canCdp 未真实检查 isAttached()；均有 RED/GREEN 测试保护。
- 最终 richtext E2E 在 _canCdp 修复后重跑，退出码 0。
- 所有自建 E2E 端口已释放，临时 profile 已删除；没有触碰原始 3.0 runtime / NAS。
- 修复仍在隔离分支，未 commit / merge。

## 2026-12-14 — Independent review and closure

### Independent review findings fixed
- [x] Upload: once CDP selection has been attempted, ACK/readback failure is unknown; no second frame selection. Frame injection rejection/empty receipt is also unknown.
- [x] Runtime build identity: replaced manual allowlist with deterministic recursive hashing across app code roots; deep dependency changes alter build_id.
- [x] First hello: invalid profile keeps an old notification-style client fail-closed.
- [x] Re-hello: invalid profile/profile_locked/group creation failure must not partially mutate an already accepted Agent identity; candidate is validated and group-resolved before atomic state commit.
- [x] Click: re-run hit-test after mouseMoved and before mousePressed, because hover may create an overlay or move the target.
- [x] MCP validator test: corrected over-escaped static assertion.
- [x] Effect state: upload selection_outcome=unknown explicitly maps to unknown / verify_first.

### Final validation after review
- [x] 13 core files: 479 / 479 tests passed.
- [x] Full npm test -- --run: 118 files / 2129 tests passed.
- [x] E2E upload: 18/18; interact: 31/31; contract: 10/10; richtext: 125/125; total 184/184.
- [x] Final richtext E2E after click/upload/build-id changes: 125/125 exit 0. The last subsequent code change only makes repeated ui.hello identity commit atomic; WS hello is covered by unit and 13-file regression.
- [x] npm pack --dry-run: 130 files listed; runtime helper, schema validator, WS server, PageManager and CLI all included.
- [x] git diff --check; no diagnostic residue.
- [x] E2E ports 65439–65442 free; review E2E profiles removed.
- [x] Original 3.0 main worktree clean; pre-existing 2.9.5 experiment modifications untouched.

## Final merge readiness

Independent review verdict: merge-ready. Commit 9d9b9f5 was fast-forward merged into local main; main is ahead of origin/main by one commit and has no working-tree changes. The fix branch remains available as a separate worktree. Nothing was pushed. The live 3.0 process and NAS were not restarted or modified; the merged code is loaded on the next normal app restart.
