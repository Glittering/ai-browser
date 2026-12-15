# App Model Discovery / Read / Verification — Frozen Task Plan

## Goal
Repair the existing App Model pipeline without creating a new agent framework: discover model objects structurally, expose a bounded normalized read contract, and verify snapshots/diffs against the exact frame/document where the baseline was captured.

Permanent contract: docs/refactor/app-model-discovery-contract.md.

## Baseline and constraints
- Workspace: /Users/Zhuanz/Documents/trae_projects/ai-browser.
- Branch/HEAD at plan creation: main / 984f18c.
- Worktree was already dirty (34 paths) when planning began. Existing Canvas, App Model and other changes are not a clean-slate baseline.
- Never reset, stash, stage, commit, merge, push, or discard pre-existing changes.
- Do not touch the parallel ai-browser-element-pipeline workspace.
- Do not restart or alter unrelated AI Browser instances.
- The RunningHub workflow is read-only verification material. Never save, edit, execute, or otherwise mutate it.

## Frozen phase order

| Phase | Scope | State |
|---|---|---|
| 0 | Baseline and contract freeze | COMPLETE |
| 1 | Structural discovery | COMPLETE |
| 2 | Normalized JSON read contract and honest counts | COMPLETE |
| 3 | Frame/document-scoped Snapshot/Diff | COMPLETE |
| 4 | Truthful capability/write reporting | COMPLETE |
| 5 | E2E, live smoke and closeout | COMPLETE |

## Mandatory protocol
Every implementation phase follows this exact order:
1. Add tests only. Give each invariant a stable test ID.
2. Run focused tests and record exact RED evidence.
3. Freeze acceptance criteria and exact production file allowlist.
4. Implement the smallest change that makes the frozen tests pass.
5. Run focused, adjacent and broad regression tests.
6. Review the complete diff, run syntax checks and git diff --check, and verify changed paths are within the allowlist.
7. Record exact commands/results and unresolved issues in progress.md and findings.md.
8. Stop at any red acceptance gate. Do not silently weaken tests or expand scope.

## Phase 1 — Structural discovery
Tests: tests/test_capability_probe.js (CP-023..CP-026), tests/test_app_model.js (AM-32..AM-36).
Production allowlist: src/main/capability_probe.js, src/main/app_model_source.js.
RED: 2 files / 6 failed / 61 passed (67 total).
Acceptance:
- Unfamiliar roots and bounded nested containers are discovered by structure, not names.
- LiteGraph global constructors and optional serialize/getNodeById methods are not prerequisites for read-only recognition.
- Discovery never invokes application accessors/methods; cycles, revoked Proxies and traversal limits are handled.
- Negative shapes remain rejected and prior adapter behavior stays compatible.
Result: COMPLETE; focused 126 tests and full 121-file / 2266-test suite passed.

## Phase 2 — Normalized read contract
Tests: tests/test_app_model.js (AM-37..AM-45).
Production allowlist: src/main/app_model_source.js only.
RED:
- AM-37..39: 3 failed / 36 skipped.
- AM-42: 1 failed / 41 skipped.
- AM-43..45: 3 failed / 42 skipped.
Acceptance:
- Public read_expr returns a fresh JSON-safe normalized projection, never raw graph objects.
- Model fields are descriptor-read; arbitrary getters, serialize/configure/mutation methods are not invoked.
- Graphs, nodes, links, groups, slots, widgets and viewports expose source count, returned count, truncation and completeness where determinable.
- Secret redaction and coordinate-space semantics are preserved.
Result: COMPLETE; App Model 45/45, adjacent 135/135 and full 121-file / 2275-test suite passed.

## Phase 3 — Frame/document-scoped Snapshot/Diff
Tests: tests/test_page_manager.js (PM-SNAP-01..12), tests/test_ws_handlers.js (WS-SNAP-01..02), tests/test_mcp_tools.js, tests/test_mcp_forwarding.js (MF-SNAP-01..02).
Production allowlist: src/main/page_manager.js, src/main/ws_server.js, src/main/mcp_server.js, src/main/mcp_tools.js. mcp_args.js and snapshot_diff.js remained out of scope.
RED: 4 files / 17 failed / 379 skipped.
Acceptance:
- Top frame remains default; explicit frame never silently falls back.
- Snapshot binds to stable host identity frameTreeNodeId/processId/routingId/frameToken.
- Document generation is finite performance.timeOrigin; URL is diagnostic, so History API changes are not new documents.
- Diff reuses baseline frame by default and rejects stale/mismatched frame/document before evaluating the expression in the wrong frame.
- Frame membership and identity are rechecked after evaluation.
- MCP and WebSocket forward frame_ref; LRU/rearm/forget/tab mismatch remain compatible.
- Tool/schema budgets remain enforced.
Result: COMPLETE; new 17/17, adjacent 396/396 and full 121-file / 2291-test suite passed. MCP schema: 18 tools / 17,188 B of 17,200 B.

Documented plan adjustment F-11:
The actual browse_diff dispatch owner is src/main/mcp_server.js, not mcp_args.js. Source inspection and forwarding tests justified adding mcp_server.js to the allowlist and excluding mcp_args.js. The evidence and rejected alternatives are recorded in findings.md.

## Phase 4 — Truthful capability/write reporting
Tests: tests/test_app_model.js (AM-46/47), tests/test_capability_probe.js (CP-027/028).
Production allowlist: src/main/app_model_source.js, src/main/capability_probe.js only.
RED: 2 files / 4 failed / 78 skipped.
Acceptance:
- Legacy supports field stays compatible.
- api_methods_present only lists actually observed methods; unknown method inspection is null.
- Every current adapter result says write_state=unverified and write_verified=false.
- Candidate write hints are explicit and never presented as guaranteed operations.
- Capability routes do not infer write support from structural shape or method presence.
- No write executor is introduced.
Result: COMPLETE; adjacent 535/535 and full 121-file / 2295-test suite passed.

## Phase 5 — E2E, live smoke and closeout

E2E files:
- e2e/app_model_ws.cjs
- e2e/modeldiff_ws.cjs

Automated acceptance:
- App Model public RPC reports write_state=unverified, write_verified=false and separates candidate hints.
- A real same-origin iframe is tested through public WebSocket RPC.
- Top-frame-only change leaves child-frame diff unchanged.
- Child-frame-only change produces a changed diff at the expected path.
- App Model E2E: PASS=33 / FAIL=0.
- Model Diff E2E: PASS=16 / FAIL=0.
- Full Vitest: 121 files / 2295 tests passed.
- API budget: 14/14; 18 tools / 17,188 B of 17,200 B.
- Node syntax checks for six changed production modules and both E2E scripts passed.
- git diff --check passed.

Authenticated current-source RunningHub acceptance:
- The original logged-in instance on port 9480 / PID 53218 was not restarted, navigated, or modified.
- Its old runtime build_id was afaa1cf10c0054aa33dfd2f3c5ad688352dee6f41e44b2d5868cdd12329da944, so the first pass was correctly not accepted as current-source evidence.
- A copy of its user-data directory was made under /tmp and used only by an isolated instance. The current source was started on port 9583 / PID 46797.
- Runtime build_id exactly matched current source: d2b4e42a1f92617f037cdb7e491d81ebc0fe506a34f3b2b5552f332bc4569c78.
- The copied profile retained the authenticated RunningHub session. The original workflow URL opened as a logged-in blank workflow and exposed the same-origin editor iframe at https://www.runninghub.cn/comfyUI.html.
- In frame-1, public ui.app_model discovered LiteGraph with 19 nodes / 19 links; returned counts matched, no items were truncated, and poked=0. The API reported write_state=unverified / write_verified=false.
- Its count_complete flag was false, accurately signalling the bounded global discovery cannot prove that no additional model exists elsewhere on the page. This is not treated as complete global enumeration.
- Snapshot captured the normalized LiteGraph read plus a temporary, non-persistent probe property in frame-1. Changing only a temporary top-frame property produced unchanged. Changing only the child-frame probe from 1 to 2 produced changed at path probe. Diff with forget=true removed the baseline.
- Cleanup verification returned typeof top probe = undefined and typeof child probe = undefined.
- No node, link, widget or workflow data was modified; no save or execution was invoked.
- The 9583 test instance was stopped. Port 9583 is closed. Original port 9480 / PID 53218 remains running unchanged.
- Temporary profile copies remain under /tmp (see progress.md); no process is using them.

Result: COMPLETE. The authenticated current-source frame-scoped Snapshot/Diff gate passed. No Phase 5 production source changes or further plan deviations were needed.

## Change control
Only revise this plan when reproducible evidence invalidates a frozen assumption, reveals a different actual code owner, or proves a correctness/security regression. Before any plan change, record exact evidence, the conflicting assumption, alternatives rejected, minimal delta and new acceptance tests in findings.md; update this plan and the permanent contract before production edits.


## Controller update — commit authorization (2026-12-15)

The initial baseline protection rule above applied before the controller had decided how to preserve the completed work. The user has now explicitly requested that commit-worthy current changes be committed. This later instruction authorizes a reviewed, scoped commit of the completed App Model / Canvas / input / verification work and its contracts/evidence. It does not authorize pushing, touching the parallel element-pipeline worktree, changing the user's live browser profile, or including unrelated personal site userscripts in the product commit. The commit boundary is determined by current diff review and test evidence, not by clearing the entire worktree indiscriminately.
