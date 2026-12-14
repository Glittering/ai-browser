# Progress — Page Observation Version + Change Journal

## 2026-12-14
- Recalled prior AI Browser context and read the remote planning skill.
- Verified main `9d1ae31` is clean and local `main` is ahead of origin by 6; source runtime PID 13272 remains active.
- Created isolated worktree/branch `ai-browser-observation-version` / `feat/page-observation-change-journal-20261214`.
- Audited existing watcher, preload bridge, main `ai:event` ingress, `getTree/getTreeViaAx`, `ui.snapshot/ui.diff`, `_axDiffCache`, ref epochs, `executeAction` wrapper, MCP tool schemas and per-tab cleanup.
- Confirmed watcher currently delays mutation event emission 500ms, polls notice nodes at 1s/5s, ignores text-node mutations, and main process broadcasts without retaining events. No observation token or action precondition exists.
- Next: freeze permanent design document, then TDD pure journal/token semantics and immediate notice capture.

## Verification log
| Gate | Result |
|---|---|
| Mainline identity and clean state | PASS |
| Isolated worktree | PASS |
| Existing architecture audit | PASS |
| Design document frozen | pending |
| Targeted tests | pending |
| Full tests | pending |
| E2E | pending |
| Main merge/runtime validation | pending |
- Froze `docs/refactor/page-observation-change-journal.md` before implementation. The document defines Observation, bounded Journal, action freshness guard, explicit volatile/notice boundaries, MCP integration, compatibility, and acceptance matrix.
- Existing source paths are now documented as authoritative; implementation will extend, not replace, watcher/IPC/tree/action systems.


## 2026-12-14 — final implementation/verification record
- Frozen permanent design doc before source changes; one E2E-proven amendment added shared DOM/AX volatile markers because watcher suppression alone did not keep the subsequent full-tree hash/revision stable.
- Added per-tab exact-WebContents Observation state, 128-entry journal, 32-token cache, max 8 projection baselines, 8192-node reconciliation limit, and 32-event cursor paging.
- Watcher: immediate bounded semantic/notice events from existing MutationObserver; legacy 500ms events retained; 300ms alert persistence proven; no raw input values stored; large subtree ID truncation is explicitly document-scope/fail-closed.
- DOM/AX: volatile nodes marked read-only; semantic hash and node reconciliation exclude volatile subtree content; parent aggregated text filters volatile descendants; target IDs remain resolvable and state attrs inside volatile regions are tracked.
- Main: full DOM/AX tree observations; same-document URL and frame Document epochs; exact sender flush ACK; double pre-dispatch based_on guard; separate per-projection baselines; fill carries its tree token.
- MCP budget evidence: standalone browse_changes failed hard existing 18-tool/17,200-byte limits, so WS retains ui.get_changes and MCP reuses browse_get_tree.changes_since. Final MCP: 18 tools / 17,158 bytes, instructions 1,482 chars.
- Full Vitest final: 119 files / 2208 tests passed. Existing E2E: 30+9+10+31 = 80/80. New observation E2E: 16/16. npm pack dry-run 132 entries; syntax/diff checks pass.
- Next: final review and docs/plan commit, fast-forward to main, restart source runtime and verify DSM read-only baseline.
- Live DSM smoke on merged source runtime: existing auth retained; watcher-ready observation token returned; 13 shared-folder AX rows and docker selected; `ui.get_changes` cursor read succeeded; same-row docker click with `based_on` was accepted; no save/delete/configuration action; final no dialog and logged in.
- All phases complete. Local main remains unpushed.
