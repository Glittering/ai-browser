# Page Observation Version + Change Journal — Frozen Implementation Plan

## Goal
Add a small, versioned observation contract to the existing AI Browser page-read/action pipeline so an Agent can know which page observation an action was based on, retrieve meaningful changes (including short-lived notices), and avoid dispatching actions when the observation's preconditions became stale.

## Existing architecture to preserve
- `src/preload/watcher.cjs` already owns a MutationObserver and emits events through `ai:event`.
- `PageManager` already receives and broadcasts those events.
- `getTree` / `getTreeViaAx` already produce semantic DOM/AX trees; `ref_epoch.js` tracks references seen by reads.
- `ui.snapshot/ui.diff` are user-supplied-JS state snapshots and remain unchanged.
- `executeAction` is the single action wrapper and is the only place to enforce freshness before side effects/dispatch.
- WebSocket `ui.subscribe` and existing event broadcast remain compatible.

## Frozen decisions
1. No new MutationObserver implementation. Improve the existing watcher.
2. No global polling, 100ms scans, screenshot comparisons, Merkle tree, or full-page hash on every mutation.
3. A full `get_tree` result receives an opaque observation ID plus `document_epoch`, `semantic_revision`, `event_cursor`, `snapshot_hash`, capture time, and explicit observer coverage/readiness.
4. Snapshot hash is computed once per full tree read from a canonical semantic projection; geometry/layout coordinates are excluded. It is provenance, not the action-authority by itself.
5. Per-tab, exact-WebContents state owns a bounded event journal (128 entries) and bounded observation-token cache (32 tokens). Tab close/reuse clears them.
6. Document/Frame replacement increments a page-wide document epoch. Same-document URL transitions create a semantic change event without replacing the document epoch.
7. Mutation tracking emits immediate, bounded semantic events from MutationObserver callbacks (microtask boundary), not the existing 500ms generic flush. Existing legacy events remain compatible.
8. Record meaningful changes: interactive state attributes, text/structure changes, focus changes, URL transitions, and notices. Do not record raw input values/password contents.
9. Notices are captured from mutation records at appearance time (ARIA alert/status/live regions plus bounded common toast patterns); a notice remains in the journal after its DOM node disappears.
10. Ignore high-confidence volatile subtrees only: video/audio/canvas, `[data-ai-volatile]`, semantic carousel roots (`aria-roledescription=carousel`), and a bounded set of known carousel track classes. Do not claim arbitrary unlabeled widgets can always be recognized.
11. WS `ui.get_changes` and MCP `browse_get_tree {changes_since}` retrieve journal entries by cursor; ordinary `browse_get_tree` remains the semantic snapshot API.
12. `browse_act` accepts optional `based_on` (observation ID). Existing callers without it remain backward-compatible and are explicitly unguarded. With it, the check is mandatory and fail-closed on unknown/evicted token, document change, unready observer, journal truncation, any unread notice, target removal/state/content change, and focus change for `press`.
13. Unrelated semantic changes do not block a target whose preconditions were not invalidated; the action receipt reports `observation_check.status=changed` and bounded change summaries.
14. No changes to Hit Test/Auth Surface, blank-page classifier/paint pipeline, existing `ui.snapshot/ui.diff`, business effect verification, or browser rendering/compositor logic.

## Allowed files
- `docs/refactor/page-observation-change-journal.md`
- `src/shared/page_observation.cjs` (new pure bounded-state / hashing / decision module)
- `src/preload/watcher.cjs`
- `src/preload/extractor.cjs` (required volatile marker on DOM semantic nodes; see evidence-based amendment below)
- `src/main/axExtractor.js` (AX volatile marker where AX exposes roledescription/media roles)
- `src/preload/bridge.cjs`
- `src/main/page_manager.js`
- `src/shared/tab_state.cjs`
- `src/main/ws_server.js`
- `src/main/mcp_tools.js`
- `src/main/mcp_args.js`
- `src/main/mcp_server.js`
- `src/main/mcp_instructions.js`
- `tests/test_page_observation.js` (new)
- `tests/test_state_tracker.js`
- `tests/test_a11y_names.js` (DOM volatile markers and parent text boundary)
- `tests/test_ax_extractor.js` (AX volatile marker propagation)
- `tests/test_mcp_tools.js` (fixed tool-count / changes_since schema)
- `tests/test_mcp_args.js` (based_on forwarding)
- `tests/test_page_manager.js`
- `tests/test_tab_state_reset.js`
- `tests/test_mcp_tool_validation.js`
- `tests/test_mcp_forwarding.js`
- `tests/test_mcp_instructions.js`
- `e2e/observation_ws.cjs` (new isolated Chromium E2E)

Any other file requires direct evidence and a plan update before editing. `package.json` and lockfiles are excluded unless the existing E2E runner proves it needs a script registration; prefer invoking the new E2E directly.

## Phases
1. Baseline evidence and worktree isolation — complete only after checking all relevant existing paths/tests.
2. Freeze permanent design contract and acceptance matrix.
3. TDD pure observation-state module: bounded journal, event cursor/truncation, semantic hash, token registry, freshness decisions.
4. TDD preload watcher: immediate ephemeral notice capture, semantic change classification, focus/value signals without exposing raw values, volatile-region suppression, readiness/flush response.
5. Main integration: per-tab state, Document/Frame epochs, IPC event journal, tree observation metadata, `ui.get_changes`, and pre-dispatch `based_on` guard at the single `executeAction` entry.
6. MCP integration: `browse_get_tree.changes_since`, `browse_get_tree.observation`, `browse_act.based_on`, and compact workflow instructions.
   - Add a read-only `volatile` marker to existing DOM/AX semantic nodes so snapshot reconciliation applies the same high-confidence volatile suppression as the watcher.
7. Verification: targeted tests, full Vitest, isolated Chromium E2E, diff/pack checks, real DSM read-only regression if the runtime can be safely restarted/reached.
8. Final review, isolated commit, fast-forward merge to local main only. Do not push.

## Acceptance gates
- A full DOM or AX tree returns an observation ID, document epoch, semantic revision, event cursor, and stable semantic hash; geometry-only movement does not change the semantic hash.
- Same semantic tree read repeatedly with no meaningful changes yields the same hash and no revision increment, while each read can still have a distinct observation ID.
- Text/structure/interactive-state changes create journal entries and increment semantic revision.
- A 300–500ms `role=alert` / `aria-live` notice that appears and disappears before the legacy polling interval is still returned by `ui.get_changes` and MCP `browse_get_tree {changes_since}`.
- Video/audio/canvas and explicitly identified carousel mutations do not increment semantic revision; notices inside unrelated volatile regions are not dropped if they carry explicit alert semantics.
- Document/frame replacement increments document epoch; old observations cannot authorize actions.
- Journal overflow is explicit; actions based on cursors older than retained history fail closed.
- An action with a fresh `based_on` token is dispatched normally.
- An action with a stale document, unknown/evicted token, lost history, unread notice, removed/changed target, or stale focus for `press` is rejected before any input event; `effect_state=none`, `dispatched=false`.
- Unrelated semantic change yields `status=changed`, includes bounded changes, and does not block an unchanged target.
- No-`based_on` legacy actions keep existing behavior and are marked unguarded only if response schema already provides an observation-check field; no breaking API change.
- MCP tool schemas and instructions describe `browse_get_tree.changes_since` and `browse_act.based_on` within the fixed tool budget.
- Full test suite, new isolated E2E, `git diff --check`, runtime syntax and package source inclusion pass.
- No modification to the running DSM settings; no push.

## Errors / deviations
| Issue | Handling |
|---|---|
| Worktree has no `node_modules` | Reuse main workspace `node_modules` by a local symlink; do not install or modify lockfiles. |
| Added DOM/AX volatile markers after E2E proved the hash still changed | Watcher-only suppression did not suffice: after a carousel child text update, `ui.get_changes` stayed empty but the next full tree incremented revision and changed snapshot_hash. Marking volatile nodes in the existing DOM/AX tree is required so snapshot hashing and watcher classification share the same boundary. Keep marker read-only and do not add a new observer. |

## Status
- Phase 1: complete (baseline/source audit and isolated worktree created).
- Phase 2: complete (permanent design contract frozen before code).
- Phase 3: complete (pure bounded state/journal/hash/freshness model).
- Phase 4: complete (immediate notice/semantic watcher, volatile boundary, bounded overflow).
- Phase 5: complete (per-tab exact-WebContents state, DOM/AX tokens, document/frame epochs, flush ACK, action double guard).
- Phase 6: complete (WS ui.get_changes, MCP browse_get_tree.changes_since, browse_act.based_on; hard MCP budget preserved).
- Phase 7: complete (119 files / 2208 Vitest; existing E2E 80/80; observation E2E 16/16; package/syntax/diff checks).
- Phase 8: complete (reviewed, committed in isolation, fast-forward merged to local main, source runtime restarted, DSM read-only smoke passed).

## Final status
Implementation, automated verification, isolated E2E, and live DSM smoke complete. No push.
