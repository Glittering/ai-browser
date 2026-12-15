# P3 follow-up — BLOCKER: tree merge must consume the canonical normalized frame records

**Model: DeepSeek-V4.1-Flash only.** Continue the existing P3 task in the isolated Trae Agent workspace. Do not switch models.

## Role and scope
Code writer/self-review only. Do not run tests, shell commands, npm, git, or Electron. Controller will verify everything.

The current P3 six-file allowlist remains unchanged and is the only authorization:
1. src/main/page_manager.js
2. src/shared/frame_probe.cjs
3. src/shared/context_sources.cjs
4. tests/test_page_manager.js
5. tests/test_frame_probe.js
6. tests/test_context_sources.js

Do not touch any other file. Do not stage/commit/reset/clean/stash/branch.

## Blocker found by independent controller review

The current P3 implementation validates frame/ledger coherence inside aggregateFrameStage and calculates frame_hints.frames_read from validated records. However, PageManager._finishAxTree still obtains frames from the raw result:
  let frames = (result && result.frames) || [];
and passes that raw list to:
- mergeFrameTrees(main.tree, frames)
- mergeFrameContext(main.context, frames)

Therefore a record that aggregateFrameStage classifies as malformed (e.g. ledger says empty but result.frames contains a matching frame record; duplicate record; missing/invalid ledger slot; malformed tree) can still be merged into the actual returned AX tree even though frame_hints says it was rejected. This violates the very invariant P3 is intended to establish. The counters and actual tree are still two separate truths.

## Required root-cause fix

Extract one canonical, pure normalization API from src/shared/frame_probe.cjs. Recommended shape:

normalizeFrameStageRecords(result) returns a fresh object containing:
- result: canonical private result preserving enumeration_status and frames_enumerated, with normalized ledger and only validated real frame records;
- frames: validated record array in ledger order (full records, not just summary ref/src pairs);
- ledger: normalized ledger slots;
- coherent: whether every supplied in-range record/slot relationship was coherent (define precisely and test it).

Requirements:
- This API must contain the same record/ledger identity contract that aggregateFrameStage currently implements.
- aggregateFrameStage MUST call this API and derive every count/outcome/summary from its normalized result; do not leave a second copy of validation logic in aggregateFrameStage.
- Keep the existing aggregate public return shape unchanged (its frames remains the summary list {ref,src}).
- PageManager._finishAxTree MUST call the same API immediately after _readOopifFrames returns and before any merge.
- It must use ONLY normalized.frames for mergeFrameTrees / mergeFrameContext.
- It must use normalized.result as input to _frameHints / aggregateFrameStage (or pass the exact normalized ledger/frames without re-normalizing, if you expose a safe API for that).
- If normalization detects a contradictory in-range record/ledger relation, set frameCoverage to unknown rather than trusting the producer sidecar. Do not count characters for records rejected from the returned tree.
- If result has the valid producer sidecar but no contradiction, preserve the existing frameCoverage identity behavior and text coverage.
- Enumeration_failed/no_frames behavior must remain frozen: empty frames/ledger result, no invented entries.
- Preserve all original valid frame record properties and ordering.
- No raw exception text is permitted into public hints.
- Keep the existing P3 post-acquisition catches: main AX tree always survives optional enrichments.

## Required test additions (still within P3 allowlist)

Add at least one PageManager test to tests/test_page_manager.js that proves the actual production _finishAxTree integration consumes normalized records, not raw frames:

Case A — non-read slot + record:
- main AX tree contains only a unique main button.
- _readOopifFrames returns frames:[{key:'frame-1', tree:{role:'generic', children:[{role:'button',...}]}, ...}], but ledger says frame-1 status='empty', enumeration_status='enumerated', frames_enumerated=1.
- Call the real _finishAxTree.
- Assert returned AX tree contains no Iframe gate for frame-1 and no child frame button.
- Assert frame_hints has outcome frame-1 invalid_result/malformed_result and frames_read=0.
- Assert no exception is thrown and main AX tree survives.
- Assert frame coverage is unknown (or public page_coverage correctly unmeasurable) because the record was rejected.
Case B — a valid matched frame read:
- valid read+gate_emitted+exact matching frame-1 record;
- assert frame-1 gate is present and frames_read=1.
These can be one table-driven test or two concise tests.

## Self-review
- Show exact single call site to normalize frames before merge.
- Show aggregateFrameStage delegates to the same normalizer (no duplicate pairing logic).
- Show PageManager never uses result.frames raw after normalization.
- Confirm exact same six paths only.
- Do not run tests/commands.
- Return updated SHA-256 for the six files and note the blocker closure.
