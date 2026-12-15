# ER-013 P2 — Public-runtime fault injection acceptance

Date: 2026-12-12

## Verdict

**P2 ACCEPTED.** Both previously INCONCLUSIVE ER-011 fault-injection boundaries are now verified through a real Electron process and the public WebSocket Browser API. The test-only injection is deterministic and tightly gated; it does not claim to simulate a renderer-originated failure.

## Exact implementation scope

Trae used DeepSeek-V4.1-Flash and modified/created exactly four allowlisted paths:
1. `src/shared/test_faults.cjs` (new)
2. `src/preload/bridge.cjs`
3. `src/main/page_manager.js`
4. `e2e/er013_fault_injection.cjs` (new)

No tests, package scripts, existing harness files, build assets, or other paths were authorized in P2. Trae performed code writing and self-review only; all runtime verification below was controller-run.

## Test-fault gate

Controller independently exercised `isTestFaultEnabled`:
- default environment → false;
- `NODE_ENV=test` alone → false;
- both test gates but no specific fault variable → false;
- exact allowlisted variable with value `'1'` → true;
- unknown variable name → false;
- allowlisted variable value `'true'` → false.

PASS. Helper requires the exact `NODE_ENV=test`, `AI_BROWSER_ENABLE_TEST_FAULTS=1`, and one exact allowlisted fault variable/value. Unknown names are closed. The helper has no filesystem or environment mutation side effects.

## Real Electron public API E2E

Command: `AI_BROWSER_PORT=9261 AI_BROWSER_E2E_HIDDEN=1 node e2e/er013_fault_injection.cjs`

- Real Electron app spawned from this workspace.
- Spawned child PID and `ui.server_info.pid` both `20984`; `harness.assertIdentity` passed before the functional assertions.
- Both fault flags were active concurrently.
- Runner only used public `ui.new_tab`, `ui.get_tree`, `ui.close_tab` (plus `ui.server_info` for identity); no CDP or private PageManager/preload introspection.

### DOM path — PASS

- Real, non-empty 4-node page tree.
- Unique fixture heading present.
- Not the fixed fallback tree.
- `context.sources.tree.status === 'complete'`.
- `context.sources.dom_context.status === 'failed'`.
- `reason_code === 'bridge_read_error'`.
- Legacy projection `read_ok === false`, `read_error === 'context-read-failed'`.
- Private injected error string absent from serialized public result.

This proves the true isolated preload `ai:extract` collector-failure boundary after tree acquisition; `ai:context` remains uninjected. It does **not** claim to reproduce an actual renderer-originated DOM fault.

### AX path — PASS

- Real, non-empty 7-node AX tree and fixture heading preserved.
- `context.sources.tree.source === 'ax'`, status complete.
- `ax_context.status === 'complete'`.
- `dom_context.status === 'complete'` because the separate `ai:context` path remains healthy.
- `frame_hints.enumeration_status === 'enumeration_failed'`.
- `frame_hints.read_status === 'failed'`.
- `frames_enumerated === null`.
- `frames_read === 0`.

This exercises the real `getTreeViaAx → _finishAxTree → _readOopifFrames → aggregateFrameStage` route.

Total E2E assertions: **22 PASS / 0 FAIL**. Exit code: **0**.

## Unit regression

Focused:
`npx vitest run tests/test_bridge_surface.js tests/test_page_manager.js tests/test_frame_probe.js --reporter=dot`

- 3/3 files passed.
- **295/295 tests passed.**

Full:
`npm test -- --reporter=dot`

- `pretest` generated the two PNG test assets via `--png-only`.
- **115/115 test files passed; 2045/2045 tests passed; exit code 0.**
- No prior DOC-MCP-3 / ICON-04 / ICON-05b / ICON-05c failures recur.

## Cleanup / preservation

- E2E owned Electron main PID 20984 exited; its WS port 9261 is free.
- Isolated userData preserved at:
  `/var/folders/c2/1hnpdbsx1572pyw4y0b3jssc0000gp/T/ai-browser-er013-9261-20983`.
- No original `ai-browser` worktree changes.
- No stage/commit/reset/clean/stash/branch operation.
- `git diff --check`: PASS.

## SHA-256 of P2 outputs

- `src/shared/test_faults.cjs`: `df80cbb4ceb52d61625c537c9b9427694665f60e075516099cb8adc721cf0d07`
- `src/preload/bridge.cjs`: `0380bd24b9e32fabc3b11ba3a50cf04c548abe1c494bc3038a262deeed331c67`
- `src/main/page_manager.js`: `6cdb1fa6709245b74f7039fbc246fae6a692e154c7e6093d919e4636f3896d70`
- `e2e/er013_fault_injection.cjs`: `48f7d8c4213720d838ab8fe28a3c48364ae897b343bf92e868ec9635a9cbdb3a`

## Residuals still open

P2 closes only the two public fault-injection INCONCLUSIVE items. P3/P4/P5 remain active:
- AX post-acquisition merge/hint assembly exception containment.
- Canonical frame counts / contradictory ledger+frames inputs.
- Centralized `context.sources` construction.
- Semantically justified sr-only DOM coverage.
- ER-010B campaign start reservation / marker / verdict durability contract and independent abrupt-crash validation.
