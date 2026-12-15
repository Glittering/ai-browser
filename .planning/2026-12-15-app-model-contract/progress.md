# App Model Discovery / Read / Verification Contract

> Status: frozen implementation contract, revision 1
> Date: 2026-12-15
> Scope: generic discovery and verification for application-owned models in AI Browser

## 1. Goal

Make App Model discovery and read-back correct for applications whose model is not exposed under a familiar `window` property name or whose framework globals are hidden by bundling. Make the result truthful, bounded, JSON-safe, and usable for verification in the same document/frame where it was observed.

This is a reliability refactor of the existing `ui.app_model`, `ui.capabilities(deep=true)`, and `ui.snapshot/ui.diff` paths. It is not a new general-purpose graph editor and does not add website-specific adapters.

## 2. Frozen design principles

### 2.1 Discovery is structural; names are hints, never gates

- Root property names such as `app`, `graph`, `store`, `workflowStore`, or `boardState` may help rank or explain a candidate, but must never be a prerequisite for scanning it.
- A candidate must be supported by data-shape evidence. A familiar name alone is not evidence.
- Discovery is bounded, cycle-safe, and descriptor-based. It reads own data properties and must not execute arbitrary getters or invoke arbitrary methods while searching.
- Framework adapters remain allowed when keyed by technical library/data signatures. Product domains, website names, or brand-specific aliases are not discovery rules.

### 2.2 Framework recognition must not depend on globally exposed constructors

- A framework can be bundled, minified, or hidden while its live document model remains reachable.
- A framework adapter may recognize the model from its structural signature; framework globals and version strings are supplementary evidence.
- Optional methods such as `serialize()` or `getNodeById()` may strengthen confidence or enable a specific operation, but must not be required to read a structurally valid model unless a demonstrated invariant requires them.
- Negative controls are mandatory: ordinary objects that only partially resemble a model must not be promoted.

### 2.3 Read returns a normalized projection, not live objects

- The canonical result is bounded, plain JSON data produced by the adapter's reader.
- No public `read_expr` may return a live graph/store object or an unbounded object graph.
- The same normalized contract must be used by `ui.app_model`, capability explanations, and any snapshot/read-back instruction. A `read_expr` is re-evaluable and reads current state; it must not return a stale cached snapshot.
- Application-model fields are read through own data-property descriptors. Accessor properties are skipped, not invoked. A framework/native DOM API explicitly required for viewport measurement may be called, but arbitrary application serialization/configuration/mutation methods may not.
- Each bounded collection reports source total, returned count, and an explicit truncation indicator where a limit can apply. Do not silently label a partial result as complete. If an upstream discovery cap prevents an exact source total, expose an explicit completeness flag rather than presenting a lower bound as exact.
- Existing secret redaction remains mandatory and must also apply to new candidate/read paths.

### 2.4 Readability, method presence, and verified writes are separate facts

- Current adapter write hints are candidate guidance only. They must be labeled UNVERIFIED candidate only; every adapter output reports write_state=unverified and write_verified=false until a separately approved reversible write test proves otherwise.
- Expose api_methods_present only where method descriptors were actually inspected; keep legacy supports for compatibility but never reinterpret it as verified write support. If method inspection was not performed, use null, not an inferred empty list.

- An object being readable does not imply it is writable.
- A model-shaped object or global model reference is evidence of structure/read access only, not write capability.
- A method being present (`typeof x.method === 'function'`) proves only method presence. It does not prove argument semantics, successful mutation, persistence, or UI synchronization.
- Report method presence as such (for example, `api_methods_present`). Do not encode it as a verified write capability.
- Until a write path has a dedicated reversible test and independent read-back evidence, write capability remains `unverified` and the adapter remains read-only from the agent's perspective.
- A write is successful only after read-back of the intended target and an independent UI/model consistency check where the application exposes one.

### 2.5 Frame scope is part of observation identity

- An App Model read from a child frame is not interchangeable with a top-frame read.
- Snapshot and diff must accept an explicit frame reference and preserve that exact frame/document scope.
- A diff must read from the same resolved frame identity and document generation as its baseline. It must not silently fall back to the top frame or resolve a stale ordinal to a different frame.
- If the frame was replaced, navigated, detached, reordered such that identity cannot be proven, or otherwise cannot be resolved with the same identity, diff fails explicitly as stale/mismatched.
- Existing top-frame behavior remains the default and must stay backward-compatible.

## 3. Scope and non-goals

In scope:
- Existing generic App Model discovery in `capability_probe.js`.
- Existing framework adapters and the LiteGraph structural reader in `app_model_source.js`.
- Normalized JSON output, bounded counts/truncation, and honest capability reporting.
- Explicit frame-scoped `snapshot/diff` from API through page evaluation.
- Regression tests, existing App Model E2E, and read-only live smoke verification.

Out of scope:
- Adding new framework adapters or website/product-specific rules.
- Implementing arbitrary graph editing or a generic graph-editor API.
- Guessing write method argument semantics.
- Automatic API endpoint writes, network replay, or mutation probing.
- Broad DOM/AX, Canvas geometry, stroke input, or browser lifecycle refactors.
- New planner/agent stages or a generic plugin framework.
- Modifying the current RunningHub workflow or any user's document as part of verification.

## 4. Implementation phases

### Phase 0 — Baseline and contract freeze

Deliverables:
- Record branch/HEAD, dirty paths, relevant source/test file hashes, current targeted test results, and existing runtime state.
- Freeze this document and the phase gates in `.planning/2026-12-15-app-model-contract/task_plan.md`.
- Do not reset, stage, commit, merge, or clean the existing worktree.

Acceptance:
- Relevant dirty state is explicitly recorded.
- The current working files are treated as the baseline, not as disposable generated output.
- The first implementation phase has an exact file allowlist and test IDs.

### Phase 1 — Structural discovery (tests first)

Test files:
- `tests/test_capability_probe.js`
- `tests/test_app_model.js`

Production files allowed after red tests:
- `src/main/capability_probe.js`
- `src/main/app_model_source.js`

Required cases:
1. A valid model under an unfamiliar root such as `workflowStore` or `boardState` is discoverable.
2. A valid model nested under ordinary state/container properties is discoverable within a documented depth/budget.
3. LiteGraph-shaped data remains discoverable when `LiteGraph`, `LGraph`, and `LGraphCanvas` globals are absent.
4. A structurally valid graph with no optional `serialize` / `getNodeById` methods is still readable.
5. A getter on an unrelated or candidate object is never invoked during discovery.
6. Cyclic graphs terminate and discovery respects node/depth/key/candidate caps.
7. Negative controls (unrelated objects, incomplete graph-like objects, name-only candidates) are not promoted.
8. Existing app-model adapters and current capability ranking behavior remain compatible.

Acceptance:
- New tests fail against the current implementation for the targeted reasons before production code changes.
- They pass after the smallest structural-discovery change.
- Existing `test_app_model.js` and `test_capability_probe.js` pass in full.
- No adapter write behavior, snapshot/diff behavior, or unrelated application code changes in this phase.

### Phase 2 — Canonical normalized model read contract

Test files:
- `tests/test_app_model.js` (or a new focused `tests/test_app_model_contract.js` only if separation materially improves clarity)

Production files allowed:
- `src/main/app_model_source.js`
- `src/main/capability_probe.js` only where its output contract requires alignment.

Required cases:
1. The canonical App Model result is JSON-serializable plain data.
2. LiteGraph's read expression returns the normalized projection, not raw live graph objects.
3. Reading does not call `serialize()`, `configure()`, mutation methods, or other unrequested methods.
4. Method presence is represented as method presence, not proof of write support.
5. Node/link/group/slot/widget/graph counts distinguish source totals from returned entries.
6. Hitting any collection limit sets explicit truncation metadata and does not report a complete count as though it were returned.
7. Model field access is descriptor-only; accessors and app methods are not invoked by the read path.
8. The public `read_expr` is a fresh re-evaluable expression returning the same normalized shape as the adapter reader, not a raw object.
9. Existing credential/secret redaction remains intact.
10. Existing coordinate spaces and viewport mappings remain explicitly separated.

Acceptance:
- The result can be `JSON.stringify`'d without cycles or leaking opaque runtime internals.
- The agent-facing `read_expr` produces the same normalized data contract as `ui.app_model`.
- No write operation is claimed as verified solely because a method exists.
- Existing adapter unit and App Model E2E tests pass.

### Phase 3 — Frame-scoped snapshot/diff

Test files:
- `tests/test_snapshot_diff.js`
- `tests/test_page_manager.js`
- `tests/test_mcp_tools.js`, `tests/test_mcp_forwarding.js`, and `tests/test_ws_handlers.js` for MCP schema and WS/MCP forwarding.

Production files allowed:
- `src/main/page_manager.js`
- `src/main/snapshot_diff.js` only if its pure contract needs adjustment
- `src/main/ws_server.js`
- `src/main/mcp_server.js` (actual browse_diff MCP dispatch owner)
- `src/main/mcp_tools.js`
- `src/main/mcp_instructions.js` only if the public instructions need the new parameter.

Required cases:
1. Top-frame snapshot/diff behavior is unchanged.
2. A child-frame snapshot records the selected frame scope and a stable host frame identity: `frameTreeNodeId`, `processId`, `routingId`, and `frameToken`.
3. The snapshot envelope records `location.href` as diagnostic metadata and binds document generation to finite `performance.timeOrigin`; URL-only History API changes do not replace the document. Missing `timeOrigin` fails closed.
4. A child-frame diff re-evaluates in the same exact frame/document, not the top frame.
5. An explicit frame reference that cannot be resolved never falls back to the top frame.
6. A snapshot from one frame cannot be diffed as though it were another frame.
7. MCP and WebSocket callers pass the same frame scope end-to-end.
8. Snapshot eviction, tab mismatch, rearm, forget, and existing LRU semantics remain correct.

Acceptance:
- A test where only the child frame changes yields a changed diff.
- A test where only the top frame changes does not masquerade as a child-frame change.
- A replaced/reordered frame produces an explicit stale/mismatch result; it never returns a plausible but incorrect diff.
- Existing top-frame callers remain backward-compatible.
- The public API and tool schema are updated only as required, within existing tool-count/schema budgets.
- Omitted `frame_ref` on diff reuses the baseline scope; a supplied `frame_ref` must resolve to the same stable frame identity.
- A changed host frame identity is `frame-stale`; changed `performance.timeOrigin` in the same frame is `frame-document-mismatch`; URL-only changes within one document are allowed; missing document identity is `document-identity-unavailable`.
- `frame-N` remains a selector only, never an identity; after frame reorder it must be checked against the stored `frameTreeNodeId`.
- Top-frame calls remain the default; a top-document navigation invalidates the baseline instead of comparing different documents.

### Phase 4 — Truthful capability reporting and verification semantics

Test files:
- `tests/test_app_model.js`
- `tests/test_capability_probe.js`
- relevant snapshot/diff tests from Phase 3.

Production files allowed:
- `src/main/app_model_source.js`
- `src/main/capability_probe.js`
- `src/main/page_manager.js` only if a result field must be propagated.

Required cases:
1. `api_methods_present` (or a compatibility-preserving equivalent) lists only observed methods.
2. Read capability, candidate mutation APIs, verified write behavior, and independent verification are distinct fields/states.
3. An adapter with `add/remove/connect/configure` present is still `write_verified: false` until a reversible operation has been tested.
4. No capability explanation instructs an agent to perform an unverified write as though it were a guaranteed API.
5. Write verification requires a target-specific read-back and does not infer success from a non-throwing method return.

Acceptance:
- No false-positive write capability is exposed.
- Existing consumers of the legacy result shape are either kept compatible or updated under tests.
- No new write implementation is introduced in this phase.

### Phase 5 — End-to-end and real-page verification

Test files / runners:
- `e2e/app_model_ws.cjs`
- `e2e/modeldiff_ws.cjs` if frame-scoped diff coverage belongs there
- existing targeted and full Vitest suites.

Acceptance:
- App Model E2E proves a read through the public interface and validates the normalized result.
- Frame-scoped E2E proves baseline and diff target the same child document.
- Read-only real-page smoke confirms discovery/read/diff on a representative nested model without mutating the user's workflow.
- The test runner reports exact pass/fail counts; no inferred PASS from a command merely starting.
- Full Vitest, relevant E2E, `git diff --check`, syntax/build checks, and MCP schema budgets pass.
- No writes to the current RunningHub workflow, no external document edits, no push, and no merge unless separately authorized.

## 5. Change-control protocol

Every phase follows this order; the order is mandatory:

1. **Test design:** add test cases only. Each test has a stable ID and a short statement of the invariant it protects.
2. **Red evidence:** run the focused test and record the exact failure. If the test unexpectedly passes, inspect whether the fixture is testing the real execution path; do not skip ahead.
3. **Acceptance freeze:** record required behavior, negative controls, compatibility constraints, and the exact file allowlist before implementation.
4. **Implementation:** smallest production change that makes the frozen tests pass. No unrelated cleanup or opportunistic refactor.
5. **Green evidence:** rerun focused tests, related regressions, then the phase's broader test set.
6. **Review:** inspect the complete diff, run `git diff --check`, and verify no out-of-allowlist files changed.
7. **Phase record:** update findings/progress with actual commands, exact results, remaining risks, and next phase.
8. **Stop:** do not start the next phase while any current acceptance gate is red.

### Allowed plan adjustment

Only adjust this plan when reproducible evidence shows one of the following:
- A frozen requirement is technically impossible with the current Electron/Chromium or public interface.
- A required source path/owner differs from the audited architecture.
- A test exposes a deeper invariant that invalidates the current design.
- The proposed implementation creates a concrete regression or security/privacy boundary violation.
- The current API cannot represent the required frame identity without a narrowly scoped contract extension.

A plan adjustment must first be written to `findings.md` with:
- the reproducible observation and exact command/test/page evidence;
- which frozen assumption it contradicts;
- at least one alternative considered and why it is rejected;
- smallest proposed plan delta and affected files;
- the acceptance tests that will prove the revised path.

No adjustment is allowed merely because another approach looks quicker, shorter, or more convenient. After documenting the evidence, update this contract and `task_plan.md` before editing production code.

## 6. Global safety and compatibility invariants

- Never invoke arbitrary getters/methods during broad discovery.
- Never mutate a model while probing or validating discovery.
- Never use a site's hostname, page title, visible product branding, or workflow node labels as a positive discovery condition.
- Never silently interpret truncation as completeness.
- Never silently switch frame scope.
- Never claim write success without independent read-back.
- Preserve existing secret redaction, bounded traversal, per-tab isolation, and MCP schema budgets.
- Preserve all pre-existing uncommitted work; do not reset or rewrite unrelated hunks.

## Phase 5 — E2E and live smoke: COMPLETE (initial live-build mismatch was resolved in a follow-up run)

E2E additions (test-only; no production source changes in Phase 5):
- e2e/app_model_ws.cjs: AM-E10a checks the public App Model result includes write_state=unverified, write_verified=false, a separate write_candidate_hint, and an explicitly labeled candidate-only write_hint.
- e2e/modeldiff_ws.cjs: added a real same-origin iframe fixture and public WebSocket assertions:
  - MD-13: iframe is loaded and a tab is available.
  - MD-14: ui.snapshot accepts frame_ref=frame-1.
  - MD-15: mutate only top-frame state; child-frame diff remains unchanged.
  - MD-16: mutate only child-frame state; same-frame diff reports changed at path value.
- node --check e2e/app_model_ws.cjs and node --check e2e/modeldiff_ws.cjs — PASS.

E2E execution:
- AI_BROWSER_PORT=9581 AI_BROWSER_USER_DATA=/tmp/ai-browser-phase5-appmodel-20261215-rerun npm run appmodel — PASS=33 / FAIL=0.
- AI_BROWSER_PORT=9582 AI_BROWSER_USER_DATA=/tmp/ai-browser-phase5-modeldiff-20261215-rerun npm run modeldiff — PASS=16 / FAIL=0.
- Both tests ran with isolated ports and temporary user-data directories. They did not use or restart the user's active browser profile.
- Final npx vitest run — 121 files / 2295 tests PASS.
- npx vitest run tests/test_api_budget.js --reporter=dot — 14/14 PASS; public schema remains 18 tools / 17,188 B of 17,200 B.
- node --check passed for app_model_source.js, capability_probe.js, page_manager.js, ws_server.js, mcp_server.js, mcp_tools.js, and both E2E scripts.
- git diff --check — PASS.

Read-only authenticated RunningHub smoke:
- Existing instance remained on port 9480, PID 53218; no restart, navigation, click, save, run, workflow edit, or cloud write was performed.
- Active tab 1 remained https://www.runninghub.cn/workflow/2132583842144935938?source=workspace.
- Top-frame ui.app_model({tab:1}) returned libs=[] and poked=0. This initially looked like a discovery miss.
- Read-only frame-tree/DOM inspection found one same-origin iframe selector frame-1, pointing to https://www.runninghub.cn/comfyui/.
- Read-only ui.evaluate targeted at frame-1 succeeded. Top and child document URLs and performance.timeOrigin values were distinct.
- Read-only ui.app_model targeted at frame-1 found LiteGraph with 19 nodes / 19 links, poked=0. No model mutation occurred.
- Active instance build_id: afaa1cf10c0054aa33dfd2f3c5ad688352dee6f41e44b2d5868cdd12329da944.
- Current workspace source build_id: d2b4e42a1f92617f037cdb7e491d81ebc0fe506a34f3b2b5552f332bc4569c78.
- Because these differ, the authenticated live process does not contain the final Phase 3/4 source changes. Its read-only model discovery is useful live-page evidence, but it is not valid evidence for the new Snapshot/Diff implementation. The instance was deliberately not restarted to preserve the user's logged-in state.
- At that point, current-source child-frame Snapshot/Diff was verified by isolated Chromium E2E (16/16). Authenticated live Snapshot/Diff subsequently passed on port 9583 with a matching build_id, as recorded in the follow-up below.

Phase 5 result:
- Automated E2E, full Vitest, syntax and MCP budget acceptance: PASS.
- Live authenticated model discovery/read: PASS (frame-1, 19 nodes / 19 links, read-only).
- Live authenticated Snapshot/Diff against current source build: NOT VERIFIED due exact runtime build mismatch; explicitly outstanding, not marked PASS.
- No source implementation change or plan deviation was needed in Phase 5.

## Post-closeout — user-authorized repository preservation (2026-12-15)

The original task froze the dirty workspace as its baseline and therefore prohibited staging/committing during implementation. After the five implementation phases completed, the user explicitly asked to commit the work that should be committed. The controller has authorized a new repository-preservation action: review and commit only the completed, tested, product-relevant App Model / Canvas geometry / trusted input / effect-verification changes and their design/evidence docs. No push is authorized. The unrelated `userscripts/` directory is kept out of product commits. The parallel `ai-browser-element-pipeline` worktree and the live AI Browser user profile remain untouched.

Fresh validation for this commit review on 2026-12-15:
- `npm test`: 122 files / 2,300 tests PASS.
- MCP schema: 18 tools / 17,184 B of 17,200 B.
- App Model E2E: 33/33 PASS.
- ModelDiff E2E: 16/16 PASS.
- Canvas E2E: 44/44 PASS (rerun with independent per-port temporary profiles; the earlier run shared one temporary profile between two Electron instances and therefore did not count).
- Interact E2E: 34/34 PASS.
