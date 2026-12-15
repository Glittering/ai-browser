# ER-013 Progress

## 2026-12-12 — Start

- Created an isolated remediation plan; preserved root-level historical planning files.
- Confirmed the workspace guard: `refactor/element-pipeline`, HEAD `3995847ee681acd6396554c92ac69677ea1fdc21`.
- Confirmed ER-012 one-file cleanup is complete and `tests/_scratch.mjs` is the sole new tracked deletion.
- Next: inspect current source and exact failing test/build contracts; record evidence before deciding implementation.


## 2026-12-12 — P3 start

- P1 accepted: four historical test failures fixed; full suite 2044/2044 at that stage.
- P2 accepted: public preload/AX failure injection E2E 22/22; focused regression 295/295; full suite 2045/2045.
- P3 root cause inspection complete. Exact allowlist and source identities frozen in `task_plan.md`.
- Next: Trae implementation within six paths; then controller tests and E2E.


## 2026-12-12 — P3 accepted

- Controller review found and fixed the raw-frame merge bypass: both DOM and AX merge paths and aggregateFrameStage now consume the same canonical frame/ledger normalizer.
- Normalizer coherence is fail-closed for unknown-key records, malformed ledger slots, contradictory non-read records, duplicates/missing/malformed pairs, and non-empty frames/ledger in no_frames/enumeration_failed results.
- Added DOM invalid-record negative test + valid-record positive control, plus a direct context-merge failure test. AX tree merge, context merge and hints assembly are independently covered.
- P3 focused tests: 306/306 before final context-merge test; final full suite: 116/116 files, 2072/2072 tests, exit 0.
- P2 real Electron public API E2E rerun after P3: 22/22 PASS.
- P3 acceptance report: P3-ACCEPTANCE.md; SHA-256 db0b208fb0ad7d526cb591ad4cd247180952b46b8f67a0116741bb3fbb08cd4b.
- Remaining: P4 sr-only semantic coverage; P5 ER-010B campaign reservation/marker/verdict durability.


## 2026-12-12 — P5 accepted

- Corrected marker and terminal publication ordering: file fsync + temp-parent fsync + rename + final-parent fsync.
- Failure injected at the final parent fsync returns stable rename-parent-fsync stage and does not report successful publication, even though the renamed record may be visible and valid.
- Independent child-process SIGKILL/restart tests passed for start reservation, provisional, marker and terminal. A fresh replay map is rejected specifically as campaign start reservation exists, and zero run children spawn.
- Standalone ER-010B suites: Preflight 83/83; Supervisor 60/60; Output 8/8; Performance Gates 47/47. Total 198/198.
- Full npm test: 116/116 files, 2081/2081 tests, exit 0.
- The old Freeze01/Freeze15 identities were preserved. Successor Freeze16 binds 71/71 entries, 19,733 bytes, SHA-256 c184261bb62d65f9f9ca1990071a1f11b3c174f3566b1abff53a085e7e8015e7; scoped status 1263 bytes / e2709ac2a984723cbae512f2cc2c49b23aaab676474d4bfb89c0b1d729ed73ea.
- P5 acceptance report: P5-ACCEPTANCE.md. Freeze16 controller record under ER-010B evidence.
- Important limit: process-crash/restart ordering is verified; physical power-loss durability remains UNVERIFIED. No campaign or measurement was authorized or launched.
