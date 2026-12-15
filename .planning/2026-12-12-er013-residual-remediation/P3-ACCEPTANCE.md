# ER-013 P3 — Post-acquisition safety and provenance acceptance

Date: 2026-12-12

## Verdict

**P3 ACCEPTED.** The three ER-011 code-level deferred items are closed:
1. AX primary tree survives each optional post-acquisition merge/hint failure.
2. Frame records and ledger now share one canonical normalizer, and both default DOM and AX paths merge only normalized records.
3. All PageManager context.sources schemas are built by one pure helper.

No commit or stage operation was performed.

## Exact implementation scope

P3 changed exactly six paths:
- `src/main/page_manager.js`
- `src/shared/frame_probe.cjs`
- `src/shared/context_sources.cjs` (new)
- `tests/test_page_manager.js`
- `tests/test_frame_probe.js`
- `tests/test_context_sources.js` (new)

The original `ai-browser` workspace was not touched. Branch/HEAD remain:
`refactor/element-pipeline` / `3995847ee681acd6396554c92ac69677ea1fdc21`.

Trae performed the initial implementation/review using DeepSeek-V4.1-Flash. Its remaining follow-up was interrupted when Trae reported insufficient credits. Controller then completed the exact same six-file follow-up and all verification. Trae did not run tests, npm, Electron or E2E.

## A. AX post-acquisition boundaries

`_finishAxTree` already receives the main AX tree before OOPIF enrichment. It now guards the optional stages independently:
- Frame-tree merge computes a candidate and assigns only after success. On failure the exact acquired main tree stays intact, rejected frames are removed from the returned coverage handoff, and frame coverage becomes unknown.
- Frame-context merge is a separate catch boundary. Failure cannot roll back a successful tree merge; a fixed `frame_context_merge: 'failed'` hint is emitted.
- Hint assembly is separately contained with a literal fallback `frame-hints-assembly-failed`.
- Frame read failure, tree merge failure and hint failure use bounded fixed reasons. Private exception strings/stacks are not included in the public context.
- Genuine primary AX acquisition errors remain outside this optional-enrichment containment and keep their existing failure contract.

New real `_finishAxTree` unit tests independently inject:
1. malformed frame tree throwing during tree merge;
2. frame context merge throwing after successful tree merge;
3. `_frameHints` throwing after successful tree merge.

All three prove the main AX tree survives, the successful earlier stage remains intact, frame coverage is only passed when justified, and raw error strings do not leak.

## B. Canonical frame record ↔ ledger normalization

`src/shared/frame_probe.cjs` exports the pure `normalizeFrameStageRecords(result)` function. `aggregateFrameStage` delegates to it and derives all public outcomes/counts from that exact normalized result.

The normalizer:
- assigns frame records to exact `frame-N` slots;
- requires every represented primary read to have exactly one matching record, a valid representation/gate and a minimally valid tree object;
- accepts only text-only gate-false with no record as a legitimate unrepresented read;
- turns missing/duplicate/malformed/wrong-key records, records attached to non-read slots, and malformed ledger slots into `invalid_result/malformed_result`;
- ignores clearly out-of-range extra records;
- marks coherence false when records cannot be associated safely or ledger slots are malformed, and when non-enumerated results carry contradictory frame/ledger data;
- derives `frames_read` solely from the validated output records and ignores caller-supplied counters.

Invariants preserved and tested:
- `frames_collected === frames_read + frames_unrepresented`;
- `frames_enumerated === frames_attempted + frames_not_attempted`;
- `frames_unrepresented` means only text-only content below the fixed gate.

Crucially, PageManager now calls this **same normalizer before any merge** in both:
- `_autoMergeOpaqueFrames` (default DOM path);
- `_finishAxTree` (AX path).

Only `normalized.frames` may enter `mergeFrameTrees` / `mergeFrameContext`. Both paths use `normalized.result` for frame hints. If the record/ledger relation is incoherent, the producer coverage sidecar is not trusted and frame coverage becomes unknown.

New adversarial cases cover valid pair, legitimate text-only gate-false, missing record, duplicate record, wrong/malformed key, out-of-range extra record, record attached to non-read slot, invalid gate, malformed tree, contradictory input counts, unkeyed record and malformed ledger slot. New PageManager tests cover both DOM rejection/positive control and the AX post-acquisition boundaries.

## C. Canonical context.sources

New pure module `src/shared/context_sources.cjs` owns the exact field-order constants and schema builders:
- `materializeDomTreeSources`
- `materializeDomContextOnlySources`
- `materializeAxSources`

All three existing PageManager source-schema paths now use those builders. PageManager remains the only object that assigns `context.sources`; the helper only materializes data. Returned objects/arrays are fresh and preserve the existing source status/reason/field-order contract. There is no repeated inline context.sources schema in PageManager.

The new 12-test helper suite verifies exact schema shapes, field ordering, complete/failed/not-requested status, legacy read-error precedence, fresh copies, and input immutability.

## Verification

Focused:
`npx vitest run tests/test_context_sources.js tests/test_frame_probe.js tests/test_page_manager.js --reporter=dot`

- 3/3 files passed.
- **306/306 tests passed** before the final independent context-merge test was added.
- Additional targeted test `P3-AX-CONTEXT-MERGE-FAIL`: **1/1 PASS**.

Final full suite:
`npm test -- --reporter=dot`

- `pretest` auto-generated only the ignored PNG test assets.
- **116/116 test files passed; 2072/2072 tests passed; exit code 0.**

Real Electron P2 runtime contract rerun after P3 production changes:
`AI_BROWSER_PORT=9261 AI_BROWSER_E2E_HIDDEN=1 node e2e/er013_fault_injection.cjs`

- **22 PASS / 0 FAIL; exit code 0.**
- DOM page tree survived while DOM context reported bridge_read_error.
- AX tree survived while frame enumeration reported enumeration_failed.
- Child PID matched `ui.server_info` before assertions.
- Owned Electron main PID 41664 was reaped and port 9261 released.
- Isolated userData retained at:
  `/var/folders/c2/1hnpdbsx1572pyw4y0b3jssc0000gp/T/ai-browser-er013-9261-41663`.

Final static checks:
- `git diff --check`: PASS.
- all six P3 files syntax-checked / covered by syntax suite.
- no staged paths.
- branch/HEAD guards unchanged.
- only the exact six P3 code/test paths modified in this round.

## Final SHA-256

- `src/main/page_manager.js`: `e5f9954876d90d9685d9f28b2dae28643102f322978cf4c2234586e88e6a8812`
- `src/shared/frame_probe.cjs`: `a74564319c0785361c3b3e311493624a0fb05d4eb67723edad5f9229ca20c59e`
- `src/shared/context_sources.cjs`: `9692aad219d11898940d4206a58540207fb9b7d4a4c52822fa2964c6fad1034e`
- `tests/test_page_manager.js`: `7be3f19bd01165ca47ba1e8787ab61f1d4ab2570a0c33806bc88ad9bf77600d7`
- `tests/test_frame_probe.js`: `fe9cddcdf07bfd82ddebb46e74fced978728981301e3dbeb3ba6777d9f2f7e4e`
- `tests/test_context_sources.js`: `0923b643e2f428958ccdbebc3ac72983f5c004ad8192026304e872a9168cff24`

## Remaining ER-013 phases

P3 closes the three code-level deferred items. Two independent workstreams remain:
- **P4:** sr-only DOM semantic coverage (currently 6/22 = 27%; AX 100%). No DOM extractor rules were changed in P3.
- **P5:** independent crash/restart validation and any required fsync-order correction for ER-010B start reservations, markers and verdicts. Existing campaign/marker durability remains `UNVERIFIED` until P5 passes.
