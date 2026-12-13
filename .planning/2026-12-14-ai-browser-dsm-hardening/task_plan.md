# AI Browser 3.0.0 — DSM Readiness & AX Geometry Hardening

## Goal
Resolve the two general browser defects exposed by real Synology DSM testing:
1. Existing tabs can fail the trusted-click Page Ready gate while a fresh WebContents succeeds; preserve fail-closed behavior but identify and fix the actual lifecycle cause.
2. AX tree nodes expose zero bounds because the normalizer assumes AXNode.bounds exists; enrich actionable AX nodes with real DOM geometry without inventing coordinates or changing click hit-test ownership.

## Immutable boundaries
- Baseline: `/Users/Zhuanz/Documents/trae_projects/ai-browser`, `main`, `e75e60fa7c4322c49abba838d55fd10e33689ffc`, package 3.0.0.
- Development worktree: `/Users/Zhuanz/Documents/trae_projects/ai-browser-3.0-dsm-hardening`, branch `fix/3.0-dsm-ready-list-20261214`.
- Do not edit the main worktree or 2.9.5 experiment worktree.
- Do not change the live Electron process or NAS during implementation.
- No DSM-specific selectors/heuristics; fixes must apply to arbitrary Chromium pages.
- Tests first: establish RED before implementation. No automatic click retries or synthetic click fallback.
- Trae is only for scoped implementation/review; architecture, root-cause analysis and acceptance remain here.

## Phases
| Phase | Scope | Status | Acceptance |
|---|---|---|---|
| 0 | Isolated worktree, state verification, recover previous plan | complete | clean code baseline at e75e60f; main runtime untouched |
| 1 | Ready failure observability | in_progress | click receipt preserves bounded machine-readable readiness reason; tests cover every failure reason and ensure no input dispatch |
| 2 | Reproduce and fix old-tab Page Ready lifecycle failure | pending | deterministic test reproduces lifecycle ordering; minimal root-cause fix; old/new tabs both ready; no extra attach/enable or weakened ownership |
| 3 | AX geometry enrichment | pending | actionable AX nodes receive verified DOM box geometry; unavailable/cross-origin/hidden nodes remain explicitly zero/unknown; no guessed geometry |
| 4 | DSM-independent integration tests | pending | multi-tab real Electron test + generic virtualized/list UI test; no DSM hardcoding |
| 5 | Full regression and independent review | pending | full unit suite, relevant E2E, diff audit; clean isolated branch |
| 6 | Runtime activation and DSM acceptance | pending | after explicit restart approval or user-requested activation: confirm runtime build identity, re-test old tab and list interactions; no NAS mutation |

## Working method
For each phase: reread plan/findings/progress; inspect exact implementation; add regression test only; prove RED; implement minimum; run targeted GREEN then related suites; update findings/progress; inspect diff and worktree. Never infer a runtime cause from a generic failure code.

## Phase update (2026-12-14)
- Phase 1: complete — bounded Ready failure reason is returned to click callers.
- Phase 2: implementation complete, runtime diagnosis pending — external debugger detach stale-entry lifecycle fixed and unit-tested; actual historical tab-2 reason remains unconfirmed until activation.
- Phase 3: complete — verified DOM geometry enrichment with explicit missing state.
- Phase 4: complete — generic Chromium list fixture, multi-tab interaction, lifecycle, contract, and richtext E2E.
- Phase 5: in progress — final full suite after last stale-detach test and final diff/review.
- Phase 6: pending — production main merge/restart and DSM re-auth acceptance.
- Phase 2 lifecycle fix now treats a confirmed debugger detach as the terminal boundary for all pending commands on that CDP session; old arming waiters settle false immediately and late ACKs are identity-isolated.
- Phase 5: complete — final full suite 551/551, 2140/2140; relevant E2E suites all pass (30/30 window-open, 9/9 lifecycle, 10/10 contract, 125/125 richtext; interact exit 0); diff check clean.
