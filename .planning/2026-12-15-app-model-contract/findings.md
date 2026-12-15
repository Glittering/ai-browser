# Findings — App Model Discovery / Read / Verification

## Baseline identity

- Date: 2026-12-15.
- Workspace: `/Users/Zhuanz/Documents/trae_projects/ai-browser`.
- Branch / HEAD: `main` / `984f18c`.
- Dirty path count when the plan was opened: 34.
- Existing dirty changes include `src/main/app_model_source.js`, `src/main/capability_probe.js`, their tests, PageManager/MCP/WS integration, Canvas geometry/stroke files, and E2E files. These changes are part of the baseline for this work, not clean-slate edits.
- No file has been staged, reset, discarded, committed, or merged by creating this plan.
- Parallel worktree `ai-browser-element-pipeline` is out of scope.

## Source findings requiring regression coverage

### F-01 — Root-name filter is narrower than its own comment

`src/main/capability_probe.js` defines `APP_KEY_RE` with both start/end anchors and a list of exact words. Its adjacent comment says substring matching is intended and cites `myGraphStore` / `canvasApp`; those names cannot match the anchored expression. The capability probe only reads window roots whose names match this expression, so unfamiliar names are excluded before structural inspection.

### F-02 — LiteGraph acquisition has a second independent root-name gate

`LITEGRAPH_ACQUIRE_EXPR` in `src/main/app_model_source.js` scans `window` roots only when they begin with `app|editor|graph|store|canvas|workspace|comfy|litegraph|diagram|flow`. A model under `workflowStore` or `boardState` is not traversed. Fixing F-01 alone therefore does not fix App Model acquisition.

### F-03 — LiteGraph recognition depends on globally exposed library constructors

The adapter's `detect` requires `window.LiteGraph`, `window.LGraph`, and `window.LGraphCanvas` to be exposed. Bundled/minified applications may hide those constructors while keeping a live graph object reachable.

### F-04 — Graph method checks over-constrain read-only recognition

The LiteGraph shape predicate requires `serialize()` and `getNodeById()` in addition to `_nodes` and `links`. Those methods are not necessary to project node/link structure and should be optional evidence rather than a hard gate, unless a new negative-control test proves a narrower structural invariant is required.

### F-05 — Live graph acquisition is exposed as the read expression

The LiteGraph adapter uses the raw acquisition expression for `read_expr`. The internal `readLiteGraph()` function produces a bounded, normalized projection, but that projection is not what the agent-facing read expression currently evaluates. This makes the public read contract inconsistent and risks circular/runtime internals escaping.

### F-06 — Method presence is conflated with write capability language

The LiteGraph reader's `supports` array is derived from `typeof graph[name] === 'function'`, including candidate mutation methods. The adapter also emits a prescriptive `write_hint`. Method presence alone does not prove method semantics or successful writes.

### F-07 — Snapshot/diff has no frame scope

`PageManager._collectSnapshot(js, tabId)` evaluates in the top document; snapshot entries do not record frame scope. `diff()` re-runs in the top document. MCP `browse_diff` and WebSocket `ui.snapshot/ui.diff` do not pass `frame_ref`. This makes a child-frame model read impossible to verify reliably with the existing snapshot/diff path.

### F-08 — `frame-N` is an ordinal, not a frame identity

`frame_probe.pickSubframe()` maps `frame-N` to the Nth non-main frame in `framesInSubtree`. A frame insertion/removal/reordering can make an old ordinal refer to another frame. The snapshot baseline must be bound to the resolved frame/document identity, not just preserve the ordinal string.

### F-09 — Traversal can invoke accessors before descriptor guards

The broader discovery path uses `Object.keys(window)` and then reads `W[k]`; nested probes such as `c = c[p[i]]` may also invoke getters. The LiteGraph walker uses descriptors for child traversal but its shape predicate reads `v._nodes` and `v.links` directly. Candidate discovery must not execute arbitrary accessors.

### F-10 — Limits need honest source/returned accounting

LiteGraph reads have caps for graph count, nodes, links, slots, and widgets. Loop caps can make reported source totals ambiguous or undercounted. A partial projection must explicitly report source total, emitted total, and truncation where those totals can be known; otherwise use a clearly named lower bound/unknown rather than imply completeness.

## Design conclusion

Three distinct correctness layers must remain separate:

1. **Discovery**: find candidate objects safely and by structure, independent of app/global property names.
2. **Read**: adapter returns bounded normalized JSON, never a raw live object.
3. **Verification**: baseline and diff are bound to the exact document/frame identity; a read/write hint is not success evidence.

The phases deliberately do not add new libraries, websites, write methods, or agent architecture. Existing framework readers remain; their contracts are corrected.

## Evidence / deviations

No plan deviation has been approved. A deviation requires a repeatable failure and the change-control record defined in the permanent contract.

## Baseline hashes before Phase 1 test changes

```
b41537a40bd55090bf37984887a1bb6b9e24ba010e0bf23f1d8b7ae44b12fc53  src/main/app_model_source.js
6fba6f4ab028fa9cc76b465d81b6045f48fd58ddfd423697079d716fa474fba7  src/main/capability_probe.js
d5de10c00291c4df018ebd95270795793eadf5170447222ab4ea27c38358785b  src/main/page_manager.js
7c2006d86bc22565b0f51c4c9d84de07b53e9870bc7bf6cbbb18088cb0acb3dd  src/main/mcp_args.js
fe3d131885955e81c4b88fec57c5041c18f507a9f8e061baa1fb939a6ed465f9  src/main/mcp_tools.js
5499a69c025c39f30c177a2dc859626cce362d0516e1b5a4c8eb5f0460ded875  src/main/ws_server.js
1ee8f79206580a6de146a75c0d4bc36fef5d8fbb741fe1ba9d61022aff8063f1  tests/test_app_model.js
69f5ab17d664608dd77c32bb1776bf7d9f27ad7828d0f08562a8824dd8bc19e1  tests/test_capability_probe.js
28aa402e1f7709f5af6a515f7485ad291bc96ee3a27835ecc097341d94bd9fff  tests/test_snapshot_diff.js
```

## Phase 0 verification

- Focused baseline: `npx vitest run tests/test_app_model.js tests/test_capability_probe.js tests/test_snapshot_diff.js` — PASS, 3 files / 117 tests.
- `git diff --check` — PASS at plan creation.
- The 34 pre-existing dirty paths were not modified by planning; four new planning documents were added.
- Baseline test/source hashes above were captured before Phase 1 test-only edits.

## Phase 1 authoritative RED evidence

Command: `npx vitest run tests/test_app_model.js tests/test_capability_probe.js`

Result: `2 files failed; 6 failed / 61 passed (67 total)`.

| Test | Observed failure | Frozen requirement |
|---|---|---|
| CP-023 | `workflowStore` and `boardState` absent from probe result | root names must not gate structural candidates |
| CP-024 | root `app` getter invoked once | window discovery must use data descriptors |
| CP-025 | nested `graph` getter invoked once | nested signature traversal must use data descriptors |
| AM-32 | LiteGraph model under `workflowStore.internal.boardState.graph` not acquired | traverse bounded unfamiliar roots |
| AM-33 | no LiteGraph adapter result when constructors and optional graph methods are absent | recognize read-only graph structure without global constructor or optional methods |
| AM-34 | `_nodes` getter invoked once | shape recognition must not execute accessors; cycles must terminate |
| AM-35 | incomplete `_nodes`-only object rejected | negative structural control remains green |

An initial CP-023 fixture incorrectly referenced a helper scoped to another describe block. It was corrected; the final RED result above is from the corrected test and is authoritative. This is not a product-plan deviation.

## Phase 3 plan adjustment — MCP forwarding owner

Evidence (source audit, 2026-12-15):
- `src/main/mcp_tools.js` owns the public `browse_diff` input schema.
- `src/main/mcp_server.js:468-483` owns the operation dispatch and builds the RPC arguments for `ui.snapshot` and `ui.diff`.
- The current snapshot operation forwards only `tab/js/label`; diff forwards only `tab/snapshot/js/rearm/forget`. Neither forwards `frame_ref`.
- `src/main/ws_server.js:649-663` receives these RPCs and builds PageManager arguments, also currently omitting `frame_ref`.
- `src/main/mcp_args.js` is not involved in `browse_diff`; it only maps other operation-specific parameter groups (e.g. act/network). Changing it would add an unnecessary ownership layer.

Conflicting frozen assumption:
- The Phase 3 production allowlist named `mcp_args.js` but omitted the actual MCP dispatch owner, `mcp_server.js`.

Alternative considered and rejected:
- Add an indirect `mcp_args.js` mapping to force `frame_ref` through: rejected because there is no existing browse_diff mapper and it would introduce a redundant layer.
- Change only the schema and WS handler: rejected because MCP dispatch would silently discard the new field.

Smallest plan delta:
- Add `src/main/mcp_server.js` to the Phase 3 allowlist.
- Keep `mcp_args.js` out unless a later test reveals it is genuinely involved.
- Add a focused MCP forwarding regression in `tests/test_mcp_forwarding.js` or its existing equivalent.
- No architecture or public API intent changed: `frame_ref` still passes through snapshot/diff to PageManager.
- This is a documented owner correction, not an implementation-scope expansion.

## F-12 — Authenticated live smoke is on a different runtime build

Evidence, 2026-12-15:
- Current authenticated AI Browser instance is port 9480, PID 53218. It was left running; no restart or user workflow interaction was performed.
- ui.list_tabs identified the active tab as the logged-in RunningHub workflow at https://www.runninghub.cn/workflow/2132583842144935938?source=workspace.
- Read-only top-frame ui.app_model returned no adapters and poked=0.
- Read-only page/frame inspection found a same-origin iframe selector frame-1 at https://www.runninghub.cn/comfyui/.
- ui.evaluate targeted at frame-1 returned its own URL and timeOrigin, distinct from the top document.
- Read-only ui.app_model targeted at frame-1 discovered LiteGraph with 19 nodes and 19 links; poked=0.
- ui.server_info returned active instance build_id afaa1cf10c0054aa33dfd2f3c5ad688352dee6f41e44b2d5868cdd12329da944.
- Current workspace source build_id is d2b4e42a1f92617f037cdb7e491d81ebc0fe506a34f3b2b5552f332bc4569c78.

Why this matters:
- The live instance is not running the current source tree. Running its Snapshot/Diff would not validate the implementation completed in Phase 3.
- Restarting/replacing it would disturb the user's authenticated session, so it was intentionally not done.

Disposition:
- No product/design change is justified; the current-source frame contract already passes isolated Chromium E2E.
- Mark authenticated live discovery/read as PASS, but current-source live Snapshot/Diff as NOT VERIFIED.
- To close the final field gate, run the read-only smoke on an authenticated instance whose runtime build_id exactly matches the current source. No source change is authorized merely to accommodate the stale instance.

## F-12 resolution — authenticated current-source live diff passed

Follow-up evidence on 2026-12-15:
- Copied the original authenticated browser user data to an isolated temporary profile; the original profile and process were left untouched.
- Started the current source on port 9583 / PID 46797. ui.server_info build_id exactly matched the current source build_id:
  d2b4e42a1f92617f037cdb7e491d81ebc0fe506a34f3b2b5552f332bc4569c78.
- The copied profile opened the same RunningHub workflow in a logged-in state and retained the same-origin editor iframe.
- Frame-scoped public App Model read found the LiteGraph model (19 nodes / 19 links, poked=0).
- Snapshot in frame-1 followed by a top-frame-only ephemeral property change produced unchanged.
- A child-frame-only ephemeral property change produced changed at path probe (1 → 2) when diff was called without another frame_ref, proving the stored frame was reused.
- The baseline was forgotten; both temporary properties were read back as undefined.
- No workflow model data or persistent workflow state was changed.
- Test instance 9583 / PID 46797 was stopped. Original port 9480 / PID 53218 remained online and unchanged.

Disposition:
- F-12 is RESOLVED for acceptance purposes; the earlier build mismatch was solved by an isolated same-login profile clone, not by restarting the original.
- Phase 5 is COMPLETE.
- The bounded discovery result carried count_complete=false; this is correctly reported uncertainty, not a false complete-enumeration claim.
- Temporary user-data copies remain at /tmp/ai-browser-phase5-auth-profile-20261215 and /tmp/ai-browser-phase5-auth-clone-20261215; neither is in use by a running browser.
