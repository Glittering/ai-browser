# Trae P3 implementation — three root-cause closures

**Model: DeepSeek-V4.1-Flash only.** Continue in the isolated Trae Agent workspace for ai-browser-element-pipeline. Confirm the visible model selection is DeepSeek-V4.1-Flash and do not switch models.

## Role boundary
You are code writer and self-reviewer only. Do not run terminal commands, tests, npm, git, Electron, or E2E. Controller performs all validation.

## Workspace guards
- Workspace: /Users/Zhuanz/Documents/trae_projects/ai-browser-element-pipeline
- Branch: refactor/element-pipeline
- HEAD: 3995847ee681acd6396554c92ac69677ea1fdc21
- Never touch original /Users/Zhuanz/Documents/trae_projects/ai-browser.
- No stage/commit/reset/clean/stash/branch operations.

## Exact six-file allowlist
You may modify/create ONLY:
1. MODIFY src/main/page_manager.js
2. MODIFY src/shared/frame_probe.cjs
3. CREATE src/shared/context_sources.cjs
4. MODIFY tests/test_page_manager.js
5. MODIFY tests/test_frame_probe.js
6. CREATE tests/test_context_sources.js

No other path is authorized. Do not change P2 files src/preload/bridge.cjs, src/shared/test_faults.cjs, e2e/er013_fault_injection.cjs.

## Mandatory preflight identities
Verify all four current files; if any mismatch, stop and report without writing:
- src/main/page_manager.js: 6cdb1fa6709245b74f7039fbc246fae6a692e154c7e6093d919e4636f3896d70
- src/shared/frame_probe.cjs: 041cc055b58bb4ff43fb7aa90c5bc6b44c54af78cdbd71a3c0e0aa8432d7461e
- tests/test_page_manager.js: 44d7174b1ab7ef24946d0fa5330894056200695c47a86927082972957dd14f8a
- tests/test_frame_probe.js: bac9e97eb686356f7b940f630c8b7ec472a9710ec0524fd87097b7f41ea2f96b

## A. Preserve acquired main AX tree across optional post-acquisition failures

Current _finishAxTree catches only _readOopifFrames. Later mergeFrameTrees, mergeFrameContext and _frameHints can throw outside the local catch; getTreeViaAx rethrows non-deadline errors, losing the valid main AX tree acquired before _finishAxTree.

Implement these boundaries:
- After extractFromDebugger returns main.tree, treat it as primary and OOPIF/frame context/hints as optional enrichments.
- Guard mergeFrameTrees independently. It returns a candidate (pure operation); assign main.tree only on success. On failure preserve exact pre-merge main.tree, discard frames for both tree merge and coverage handoff, set frame coverage unknown, and emit fixed degradation metadata. Never expose exception message/stack.
- Guard frameProbe.mergeFrameContext independently. Compute candidate before assigning; on error leave previous main.context intact, keep any successful tree merge, and emit a fixed degradation code.
- Guard _frameHints independently. If it fails, set a fixed, safe hint shape such as {auto_ax:'failed', reason:'frame-hints-assembly-failed'} plus an explicit bounded stage marker if needed. Do not include error.message or arbitrary thrown objects. The fallback itself must be constructed with a trivial literal so its failure cannot escape.
- If _readOopifFrames itself throws, preserve existing behavior but use a bounded fixed reason rather than raw exception message where possible.
- If a tree merge fails, do not pass those unmerged frame records to _annotateCoverage; unknown frame contribution must produce unmeasurable coverage rather than a false denominator.
- A context-merge failure cannot undo a successful tree merge; hint assembly failure cannot undo either.
- Genuine main AX acquisition failures must remain failures. Containment starts only after extractFromDebugger returned main.tree.
- For diff/subset/value-fetch expansion failures, keep the existing explicit failure contract; do not silently claim a successful diff when it was not produced.
- Add deterministic unit tests against the real _finishAxTree method (not a parallel reimplementation):
  1. stub _readOopifFrames to return a valid outer result with a malformed frame tree that makes mergeFrameTrees throw; assert original main tree and context survive, fixed frame_hints failure reason, unmerged frames not counted for coverage.
  2. independently stub _frameHints to throw; assert main tree and successful merge remain, fallback hint is stable, raw error text absent.
  3. if context-merge test seam is practical, prove it does not undo tree merge. Avoid widening production module interfaces just for mocking; first two tests mandatory.
- Never turn a post-processing error into tree=null or a fake success.

## B. Make frame ledger and frame records one canonical invariant

Current aggregateFrameStage normalizes ledger slots but calculates frames_read from raw frames.length. It does not validate record identity against a successful gate-emitted ledger entry.

Implement a pure normalization step inside src/shared/frame_probe.cjs:
- Normalize existing ledger by positional slot first, retaining current closed statuses, reason sanitization and enumeration rules.
- Build candidate map from frame records keyed by exact record.key frame-N; require record object + exact key + tree object with sensible shape (at least a plain object with role string; validate only minimum contract and avoid overfitting every node field).
- Detect duplicates per slot. Never choose one arbitrarily when duplicate keys exist.
- For every normalized ledger slot:
  * status='read', representation='text_only', gate_emitted=false: sole legitimate unrepresented success; it must have NO frame record.
  * every other status='read': must have representation in allowed values (nodes/text_only), gate_emitted=true, and exactly one matching valid frame record.
  * non-read status: must have no frame record.
- A missing record for an emitted read, duplicate record, wrong/malformed record, record against non-read, gate=false on nodes, or text_only/gate=false with an unexpected record => normalize that slot to invalid_result/malformed_result and discard its untrusted record. Public output must not claim that such a primary read was a valid collected frame.
- Extra records outside enumerated slot range are ignored (as existing extra ledger slots are).
- Emit result.frames only in ledger slot order with exact validated pairs.
- Derive all aggregate counts from normalized ledger + validated frames. Specifically frames_read is validated result.frames.length, not raw frames.length or input.frames_read. Ignore supplied frames_read/frames_collected/counters.
- Enforce frames_collected === frames_read + frames_unrepresented for every normalized result.
- Keep frames_unrepresented restricted to exact existing text_only / gate_emitted=false condition.
- Keep frames_enumerated === frames_attempted + frames_not_attempted.
- Keep reason_code/context_status allowlists unchanged.
- Preserve current public frame record objects exactly (do not strip tree/label/src/context/stats on valid records).
- Add table-driven adversarial matrix in tests/test_frame_probe.js for: one valid represented read pair; legitimate text_only gate=false/no record; emitted read with missing record; duplicate record for one key; wrong or malformed key; extra record beyond enumeration count (ignored); record associated with empty/failed ledger; gate=false on representation=nodes; malformed tree shape; contradictory incoming frames_read/frames_collected values ignored. Assert exact normalized frames + outcomes and both count equations for every case.
- Existing ledger-only tests currently pass read records without frame objects. Update those fixtures to provide internally consistent records, or split out a separate exported pure ledger normalizer; do not loosen new invariants.

## C. Centralize context.sources schema

Create src/shared/context_sources.cjs. It must be pure (no Electron, no PageManager, no env/fs side effects) and export:
- DOM_CONTEXT_FIELDS
- DOM_STATS_FIELDS
- AX_CONTEXT_FIELDS
- MERGE_FILL_KEYS
- materializeDomTreeSources(treeOutcome, domContextOutcome) → {sources, read_ok, read_error?}
- materializeDomContextOnlySources(domContextOutcome) → sources
- materializeAxSources(domContextOutcome, mergedFields, mergedStatsFields) → sources

Exact contract to preserve from current PageManager:
1) DOM tree:
   sources.tree={source:'dom',status:treeStatus||not_requested,reason_code:treeReason||null}
   sources.dom_context={status:domStatus||not_requested,reason_code:domReason||null,fields: complete ? exact DOM_CONTEXT_FIELDS : [],stats_fields: complete ? exact DOM_STATS_FIELDS : [],merged_fields:[],merged_stats_fields:[]}
   sources.ax_context={status:not_requested,reason_code:null,fields:[],stats_fields:[]}
   read_ok iff tree and DOM context both complete.
   if false, read_error is tree-read-failed if tree not complete, else context-read-failed.
2) Context-only:
   sources.tree={source:'dom',status:not_requested,reason_code:null}
   dom_context shape as above (complete lists or empty, merged arrays empty)
   ax_context not_requested with empty lists.
3) AX:
   sources.tree={source:'ax',status:complete,reason_code:null}
   dom_context shape with DOM source status/reason and observed field arrays only if complete; merged arrays contain exactly actually copied field names.
   ax_context={status:complete,reason_code:null,fields:AX_CONTEXT_FIELDS,stats_fields:[]}.
- All output objects/arrays must be fresh; never return shared mutable exported array references.
- Keep PageManager as the only owner/assigner of ctx.sources. Helper builds objects only.
- Move DOM_CONTEXT_FIELDS, DOM_STATS_FIELDS, AX_CONTEXT_FIELDS and MERGE_FILL_KEYS into helper and import required lists in PageManager. Keep coverage-only inputs in PageManager.
- Replace current three schema literals with these three helper functions. No other inline sources schema literals should remain in page_manager.js.
- Do not change source statuses, field ordering or public field names.

Create tests/test_context_sources.js:
- exact contract fixtures for DOM complete, tree failed, context failed, context-only complete/failed, AX complete/failed supplementation.
- Verify ordering, merge-field copying inputs, exact legacy read error precedence.
- Verify returned arrays/objects fresh across calls and modifying one result does not mutate module constants or another result.
- Verify inputs are not mutated.

## Code style / self-review
- Minimal/root-cause implementation; preserve comments only where accurate.
- No generic abstraction framework.
- Do not run any commands or tests.
- Review own diff and prove exactly six allowlisted paths changed.
- Check no other inline context.sources schema literal remains in PageManager.
- Return resulting SHA-256 for all six files, concise notes, caveats. Do not claim tests passed; controller will verify.
