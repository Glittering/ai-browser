# P3 follow-up addition — apply canonical frame normalization to the DOM merge path too

**Model: DeepSeek-V4.1-Flash only.** This is an addition to the already-submitted P3 follow-up. Keep the same six-file allowlist and do not run commands/tests.

## Why this is required

Controller found that PageManager._autoMergeOpaqueFrames (DOM/default tree path) also reads the raw result.frames and passes them directly to mergeFrameTrees / mergeFrameContext, just like the AX path did before the last follow-up.

The canonical frame/ledger invariant is shared by the DOM and AX producers. If only _finishAxTree consumes normalized records, the default DOM path can still merge a contradictory record that aggregateFrameStage classifies as malformed. That would leave the default read path and AX read path inconsistent.

## Extend the previous required change

The normalizeFrameStageRecords(result) API in src/shared/frame_probe.cjs must be used by BOTH:
1. PageManager._finishAxTree
2. PageManager._autoMergeOpaqueFrames

For _autoMergeOpaqueFrames:
- Immediately after _readOopifFrames returns, normalize it using the shared API.
- Only normalized.frames may be passed to mergeFrameTrees and mergeFrameContext.
- _frameHints must receive the normalized private result (not raw records) and normalized.frames.
- If normalization reports any contradictory in-range pair, frame_coverage must become unknown; do not trust _frameCoverageByResult for that contradictory result.
- If normalization is coherent, retain the normal WeakMap sidecar coverage behavior.
- Preserve current _autoMergeOpaqueFrames wrapper contract {frames, frame_coverage}; never expose the normalized private ledger/records through public context.
- A contradiction must not throw away the main DOM tree. Bad frame records are simply rejected and the primary DOM tree is preserved.
- If all frame records are rejected, the tree must not get a synthetic Iframe gate for them; frame_hints must report their invalid_result/malformed_result outcomes.
- Keep normal valid frame merges byte-for-byte behavior-compatible.

## Required test

Add a deterministic PageManager test (tests/test_page_manager.js, same existing allowlist) that:
- starts with a valid minimal DOM tree/context;
- stubs _readOopifFrames to return one frame record but ledger says that exact slot is empty;
- invokes the real _autoMergeOpaqueFrames;
- asserts the returned frame wrapper has frames=[] and frame_coverage unknown;
- asserts the original DOM tree is preserved with no Iframe gate from the invalid frame;
- asserts context.frame_hints reports invalid_result/malformed_result and frames_read=0;
- adds a positive control with a valid read+gate+matching record that still merges a frame gate.

## Self-review
- Both DOM and AX PageManager paths call the same exact normalizer.
- Neither path reads raw result.frames after normalization.
- aggregateFrameStage delegates to the normalizer too.
- Exactly the same six allowlisted files only.
- No commands or tests executed by Trae.
