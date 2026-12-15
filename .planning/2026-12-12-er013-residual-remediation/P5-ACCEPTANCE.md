# ER-013 P5 — Crash/restart publication durability acceptance

Date: 2026-12-12

## Verdict

**P5 ACCEPTED for publication ordering, process-crash recovery, and fail-closed replay protection. Power-loss durability remains UNVERIFIED.**

The missing post-rename parent-directory synchronization was added to marker and terminal verdict publication. Real child processes were killed immediately after successful directory-fsync boundaries; a separate parent process reopened and validated each persisted record. A restart attempt using the durable campaign start reservation was rejected before any run child could spawn.

## Exact P5 implementation scope

Exactly three code/test paths changed in P5:
- `e2e/er010b_preflight.cjs`
- `tests/test_er010b_preflight.js`
- `tests/test_er010b_run.js`

Controller-only evidence additionally created:
- `docs/refactor/element-pipeline/evidence/ER-010B/CAMPAIGN-AUTHORIZATION-03/SOURCE-IDENTITY-FREEZE-16/SOURCE-IDENTITY-MANIFEST-16.json`
- `docs/refactor/element-pipeline/evidence/ER-010B/CAMPAIGN-AUTHORIZATION-03/SOURCE-IDENTITY-FREEZE-16/CONTROLLER-SOURCE-IDENTITY-FREEZE-16.md`
- this acceptance report and ER-013 planning updates under `.planning/2026-12-12-er013-residual-remediation/`.

Historical Freeze01 and Freeze15 artifacts were not changed.

Branch / HEAD: `refactor/element-pipeline` / `3995847ee681acd6396554c92ac69677ea1fdc21`. No files were staged or committed. The original `ai-browser` workspace was not touched.

## Production correction

`publishMarkerAtomic` and `publishTerminalVerdict` previously did:

`writeFileChecked(temp)` → `rename(temp, final)` → return

`writeFileChecked` already fsynced the temporary file and its parent directory. However, the subsequent rename changed the parent directory entry again. Both writers now perform a second `fsyncDir(finalParent)` after rename and return the record only after this final synchronization succeeds.

If this post-rename directory fsync fails, the writer throws a stable error with `stage: 'rename-parent-fsync'`. The final file may already be visible and validate correctly, but the call is not reported as successful. The caller therefore remains fail-closed.

Preserved ordering:
- Start reservation: exclusive create → complete write → file fsync → parent directory fsync → checked close. It is confirmed only when all required stages succeed.
- Provisional verdict: exclusive create → complete write → file fsync → checked close → parent directory fsync.
- Marker: exclusive temporary file → complete write → file fsync → checked close → temporary-parent fsync → rename → final-parent fsync.
- Terminal verdict: same atomic publication sequence as marker, including final-parent fsync after rename.

No production failpoint or bypass was introduced.

## Independent child-process SIGKILL/restart evidence

New test `P5 real child SIGKILL/restart preserves all four fsynced campaign artifacts and blocks replay` launches independent Node worker processes. Each worker invokes the actual production writer, wraps `fs.fsyncSync`, performs the real fsync first, then sends SIGKILL to itself at the required directory-sync boundary. The parent observes the SIGKILL and starts a fresh read/validation path.

Verified cases:

1. **Start reservation** — child killed after the parent-directory fsync. Restart reads the complete exact JSON record. A second `createStartReservation` returns the existing-reservation classification rather than creating/overwriting another reservation.
2. **Provisional verdict** — child killed after its parent-directory fsync. Restart parses the complete record and `validateVerdict` accepts it as `PROVISIONAL`.
3. **Run marker** — child killed only after both the temporary-entry parent sync and the post-rename final-parent sync. Restart parses and validates the marker, including its content hash and `publication: atomic-rename`.
4. **Terminal verdict** — child killed only after both required directory syncs. Restart parses and validates the terminal record and confirms `terminal: true`.
5. **Replay refusal** — a fresh profile map with unused run roots but the durable campaign reservation/provisional/terminal paths is passed to `runCampaign`. Preflight rejects it with `campaign start reservation exists`; spawn count remains zero.

These tests prove behavior across abrupt process death and a new process reading the same live filesystem. They do not simulate host power loss, kernel crash, storage-controller cache loss, filesystem journal loss, or physical media failure.

## Publication failure injection

New preflight tests verify exact sequence for both marker and terminal:

`file-fsync → temp-parent dir-fsync → rename → final-parent dir-fsync`

Separate tests inject failure at the second directory fsync, after rename. Both writers throw with `stage: rename-parent-fsync`. The final path can be visible and the record can validate, but the writer does not return success. This is the correct unconfirmed-publication result.

## Test results

ER-010B standalone Node runners (these files are intentionally excluded from Vitest and are run directly with Node):

| Runner | Result |
|---|---:|
| `node tests/test_er010b_preflight.js` | **83/83 PASS** |
| `node tests/test_er010b_run.js` | **60/60 PASS** |
| `node tests/test_er010b_output.js` | **8/8 PASS** |
| `node tests/test_er010b_performance_gates.js` | **47/47 PASS** |
| **Total** | **198/198 PASS** |

Full project suite:
- `npm test -- --reporter=dot`: **116/116 files passed; 2081/2081 tests passed; exit code 0**.
- `git diff --check`: PASS.
- `node --check` for all three P5 source/test files: PASS.

## Freeze16 successor source identity

The previous source identity failure was a stale-pin condition: the active P3/P4 worktree no longer matched the old Freeze01/Freeze15 source snapshot. The old freezes were preserved. A successor Freeze16 manifest was created and externally bound by the Preflight constant.

- Manifest: `SOURCE-IDENTITY-FREEZE-16/SOURCE-IDENTITY-MANIFEST-16.json`.
- Entries: **71/71 verified**.
- Size: **19,733 bytes**.
- SHA-256: `c184261bb62d65f9f9ca1990071a1f11b3c174f3566b1abff53a085e7e8015e7`.
- Scoped source status: **1,263 bytes**, SHA-256 `e2709ac2a984723cbae512f2cc2c49b23aaab676474d4bfb89c0b1d729ed73ea`.
- The three P3 runtime dependencies newly added relative to Freeze15 are `src/shared/frame_probe.cjs`, `src/shared/context_sources.cjs`, and `src/shared/test_faults.cjs`.
- Preflight remains externally pinned (not included in its own manifest): **60,089 bytes**, SHA-256 `1aa8aa513d8b2107bb8846a248a4f89f27dbe915a3faaacc32cecd6e8f09d27e`.
- The production verifier returned `ok=true`, `entries_verified=71`, `entries_total=71`.
- The independent test `source identity: frozen pin binds the canonical manifest and verifies 71/71` passed.

Freeze16 is a source identity freeze only. It does not authorize a validate-only operation, host compatibility smoke, Electron campaign, run1/run2, or measurement.

## Final P5 SHA-256

- `e2e/er010b_preflight.cjs`: `1aa8aa513d8b2107bb8846a248a4f89f27dbe915a3faaacc32cecd6e8f09d27e`
- `tests/test_er010b_preflight.js`: `15b526aedfd41c687decf1a7f8861e055d11607137ccac4cf70e403ad80d9642`
- `tests/test_er010b_run.js`: `1dee4a004b713018dcfaa2eebce692f1ccb786d5a0b1ed07f9ef956ced4bcda8`
- Freeze16 manifest: `c184261bb62d65f9f9ca1990071a1f11b3c174f3566b1abff53a085e7e8015e7`

## Remaining limit / campaign boundary

`durability` in marker, provisional and terminal schemas deliberately remains **UNVERIFIED**. The completed evidence is a process-kill/restart test over a live filesystem, not a power-loss durability test. No campaign was launched. C06 remains terminal INVALID / consumed / no retry; no C01-C06 replay is permitted. A fresh C07 campaign still requires its own separate prelaunch review and one-use authorization. This P5 acceptance does not issue that authorization.