# Progress

## 2026-12-14 — Continue from DSM runtime acceptance
- [x] Recalled prior RemoteCommander thread and project constraints.
- [x] Verified main worktree clean at e75e60f and live source Electron PID 55829; no restart or NAS change.
- [x] Created isolated worktree `ai-browser-3.0-dsm-hardening` on `fix/3.0-dsm-ready-list-20261214`.
- [x] Read prior repair plan and current PageManager/AX implementation.
- [x] Confirmed old-tab click failure is currently under-diagnosed: `_ensurePageReady` reasons are collapsed by `_targetAwareGate`; logs contain no useful cause for this test window.
- [x] Confirmed AX geometry defect: normalizer expects AXNode.bounds although CDP AXNode has no bounds field; current zeros are structural.
- [ ] Add RED tests for readiness-reason propagation; implement bounded diagnostics without changing fail-closed semantics.
- [ ] Reproduce old-tab failure cause in deterministic multi-tab lifecycle test and fix only the demonstrated root cause.
- [ ] Add verified DOM geometry enrichment for AX nodes with explicit unknown state on failure.
- [ ] Run full and real-Electron regression; update final audit.

## Errors / observations
- No useful `cdp_*` records in current user-data error log for the observed tab 2 failure; cannot yet infer detached vs arming/watch failure.

## 2026-12-14 — Implementation and validation
- [x] Added structured click readiness reason passthrough while preserving `unavailable_before_dispatch` and zero-input fail-closed behavior.
- [x] Added exact CDP debugger `detach` listener; retires stale entry, removes both listeners, clears watch/arming state, preserves pending attempt ownership and allows later rebuild.
- [x] Added tests for external detach recovery and stale detach callback identity.
- [x] Added AX DOM box-model enrichment with bounded concurrency/node count and explicit unavailable/not-requested state.
- [x] Added semantic text-only sibling leaves for grid/list layouts, with safeguards for semantic ancestors, pointer/ARIA controls, isolated spans, and error/toast/alert messages.
- [x] Added hard auth-wall detection for explicit session-expiry text to prevent stale cookie false positives.
- [x] Full suite before final stale-detach test: 551/551 suites, 2138/2138 tests; final suite still pending.
- [x] Real Electron E2E: interaction exit 0; contract 10/10; lifecycle 9/9; richtext 125/125.
- [x] Real Chromium fixture: AX geometry 15/15 nonzero; grouped list text surfaced as 4 text nodes with real bounds.
- [x] Production `main` and running user PID 55829 untouched; isolated test Electron process groups/ports cleaned.
- [ ] Final full suite, diff audit, and independent review.
- [ ] Merge into local main and activate source runtime only after final review; re-test DSM after user re-authenticates.

## Runtime observations
- DSM page now explicitly reports session expired; earlier `auth_state.logged_in=true` was a stale-cookie false positive. Added source fix and tests.
- Tab-2 Ready rejection reason still unconfirmed until the new source is activated; current user runtime is intentionally untouched.
- [x] Strengthened detach semantics: confirmed session termination abandons all old-session pending commands, clears stale domain/ACK/poison state, and settles the old Ready waiter immediately; added regression for never-settling `Page.enable` and late old ACK.
- [x] Final full Vitest after detach-pending terminalization: 551/551 suites, 2140/2140 tests passed.
- [x] Final relevant E2E: window-open/popup 30/30; lifecycle 9/9; contract 10/10; richtext 125/125; interact exit 0.
- [x] Live DSM AX inspection: 13 shared-folder entries are present as `role=option` with real coordinates; found AX action-map gap (option had `actions=[]`).
- [x] Centralized ARIA widget actions in `src/shared/aria_widget_actions.cjs`; DOM and AX readers now share one role/action source. Paired tests prove option `click/focus` parity.
- [ ] Re-run final full suite and E2E after shared-map change, merge follow-up commit, restart source runtime, and safely click/expand one DSM shared-folder row.
