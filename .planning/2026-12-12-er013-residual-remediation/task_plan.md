# ER-013 P5 — ER-010B crash/restart publication durability

Date: 2026-12-12
Status: P5 ACCEPTED — process-crash/restart and fail-closed publication verified; hardware power-loss durability remains UNVERIFIED

## Objective

Close the missing post-rename directory synchronization in run markers and terminal verdicts. Independently validate reservation, provisional, marker and terminal publication across abrupt child-process termination and restart. Keep the public `durability: UNVERIFIED` field unchanged because SIGKILL/restart on a live filesystem is not a power-loss test.

## Exact allowlist

1. MODIFY `e2e/er010b_preflight.cjs`
2. MODIFY `tests/test_er010b_preflight.js`
3. MODIFY `tests/test_er010b_run.js`

No other source/test path is authorized in P5. P1-P4 code remains frozen.

## Preflight SHA-256

- `e2e/er010b_preflight.cjs`: `9bb08972df36307f3f9972a21a7144a93a958ffdd258fe8e063a7e1634c7434c`
- `tests/test_er010b_preflight.js`: `11d852a3e086ab816632384f9b44906ff5a604ff759bec62299084e0f12078e3`
- `tests/test_er010b_run.js`: `c9f14527f78a17940e7734ce3921feb94c65d812d72313bed82fa704ae1ead89`

## Findings

- `createStartReservation`: exclusive create -> complete write -> file fsync -> parent directory fsync -> checked close. VALID requires confirmed state and close ok.
- `writeProvisional`: exclusive create -> complete write -> file fsync -> checked close -> parent directory fsync.
- `writeFileChecked`: exclusive create -> complete write -> file fsync -> checked close -> parent directory fsync.
- `publishMarkerAtomic`: writeFileChecked(temp) -> rename(temp, marker) -> **currently missing parent directory fsync after rename**.
- `publishTerminalVerdict`: writeFileChecked(temp) -> rename(temp, terminal) -> **currently missing parent directory fsync after rename**.
- `durability` fields deliberately remain `UNVERIFIED`.

## Required correction

- After marker rename, fsync the marker root directory. If this fails, throw a stable `stage='rename-parent-fsync'` error; never report publication as confirmed.
- After terminal verdict rename, fsync its parent directory with the same bounded error stage.
- A final file may be visible when post-rename directory fsync fails; the API must throw and caller must fail closed/provisional, not claim success.
- Keep temp-file content fsync and existing parent fsync before rename; no rename may occur after failed write/file-fsync/close/temp-parent-fsync.

## Required tests

1. Test exact order for marker and terminal: file fsync -> temp-parent fsync -> rename -> post-rename parent fsync.
2. Inject failure only in the post-rename parent fsync. Assert publication throws with stable stage; final record is intact/valid (but outcome remains unconfirmed); no success return.
3. Spawn real child Node processes for reservation, provisional, marker and terminal publication. In child, wrap fs.fsyncSync, call the real fsync, then SIGKILL the child immediately after the required directory fsync boundary. Parent must observe SIGKILL, restart/read each artifact, and validate full JSON/hash/invariants.
4. After reservation or provisional exists from a killed process, attempt to restart the campaign using the same profile map; assert `campaign-already-reserved`, no child spawn and no overwrite.
5. For marker/terminal, verify exact persisted record with `validateMarker` / `validateVerdict` after process death. Verify terminal presence blocks campaign replay.
6. Do not add generic production failpoints. Test instrumentation is child-process-only and restores no persistent runtime hooks.

## Limits and claims

- A process kill after fsync validates ordering, complete records, and restart/fail-closed handling on the live filesystem.
- It does not simulate power loss, controller cache loss, kernel crash, or hardware durability guarantees.
- Therefore do not change `durability: UNVERIFIED` to VERIFIED and do not claim power-loss durability.

## Acceptance

1. Focused ER-010B preflight/run tests pass.
2. New child-process crash/restart matrix passes for all four artifact types.
3. Full `npm test -- --reporter=dot` passes.
4. Existing ER-010B campaign anti-replay, invalid/consumed/no-retry and source-identity semantics remain unchanged.
5. Exactly three allowlisted paths changed.
6. P1-P4 acceptance records and prior source identities remain intact.

## P5 execution outcome — ACCEPTED

- Post-rename final-parent fsyncDir is now required after marker and terminal rename.
- Marker and terminal writer fail closed with stage=rename-parent-fsync if that final directory fsync fails.
- Independent child-process SIGKILL/restart matrix passed for start reservation, provisional verdict, run marker, and terminal verdict. Restart validates full records; campaign replay is rejected by the durable start reservation before spawn.
- Standalone ER-010B Node runners: Preflight 83/83, Supervisor 60/60, Output 8/8, Performance Gates 47/47 — 198/198 total.
- Full project suite: 116/116 files, 2081/2081 tests, exit 0.
- Freeze16 successor manifest accepted: 71/71, 19,733 bytes, SHA-256 c184261bb62d65f9f9ca1990071a1f11b3c174f3566b1abff53a085e7e8015e7. Freeze01/Freeze15 remain immutable.
- P5 acceptance: P5-ACCEPTANCE.md; SHA-256 ab072101fe365f03bd5aa8ca0c36795d28cbf7ee86441100035105eb6e7b0175.
- Freeze16 controller acceptance: evidence/ER-010B/CAMPAIGN-AUTHORIZATION-03/SOURCE-IDENTITY-FREEZE-16/CONTROLLER-SOURCE-IDENTITY-FREEZE-16.md; SHA-256 d45b564c4af27f98295db1b08caff852b3702083130f3bcf15efbf471905c0c3.
- No campaign/host smoke/validate-only/Electron measurement was launched. C06 remains terminal INVALID / consumed / no retry. C07 requires a separate prelaunch review and one-use authorization.
- durability remains UNVERIFIED because live-filesystem process kill/restart is not a power-loss or hardware-cache-loss experiment.
