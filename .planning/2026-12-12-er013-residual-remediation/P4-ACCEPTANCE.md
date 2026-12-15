# ER-013 P4 — Screen-reader-only semantic text acceptance

Date: 2026-12-12

## Verdict

**P4 ACCEPTED.** The default DOM semantic tree now preserves narrowly identified screen-reader-only content as explicit non-visible semantic nodes. The `/sr-only.html` DOM coverage gap is closed.

## Scope

Exactly five P4 paths changed:
- `src/preload/extractor.cjs`
- `tests/test_semantic_extractor.js`
- `e2e/readcov_ws.cjs`
- `tests/test_doc_coverage.js`
- `tests/test_label_rendered_text.js`

The fifth test file was added after the first full-suite run found that legacy LBL-2 required `display:none` descendant text to leak into a parent label. That contradicted the same file's stated principle that labels contain rendered text. The positive fallback now asserts that visible descendant text survives the no-innerText fallback while hidden descendant text remains excluded.

No P1/P2/P3 files were edited in this phase. Branch/HEAD remain `refactor/element-pipeline` / `3995847ee681acd6396554c92ac69677ea1fdc21`. No staging or commit.

## Implementation

- Added narrowly scoped recognition for exact screen-reader class tokens (`sr-only`, `screen-reader-only`, `visually-hidden`, etc.) and strong absolute/fixed negative-offset patterns.
- The classifier requires meaningful accessible text and is checked only after `isHidden`; it does not turn every bare span/div into a semantic node.
- Noninteractive auxiliary text receives `screen_reader_only`, omits `visible`, and retains no actions. Interactive skip links retain link semantics and click actions.
- `renderedTextFallback` now walks the subtree, excludes hidden descendants and script/style content, and skips sr-only descendants when building ancestor labels so the auxiliary text is represented once by its own node.
- `isHidden` now propagates `display:none`, `visibility:hidden`, `hidden`, and `aria-hidden=true` through ancestors, including body/html.
- The readcov fixture now requires both SROMARK in DOM and AX, coverage `[0.9,1]`, and an independent node carrying `screen_reader_only`.
- DC-9d now encodes full 22/22 coverage rather than preserving the historical 27% miss.

## Tests and real Electron evidence

Focused unit tests:
- `tests/test_label_rendered_text.js`, `tests/test_semantic_extractor.js`, `tests/test_floating_layer.js`: **72/72 PASS**.
- Negative cases verify `aria-hidden`, `display:none`, `aria-hidden` ancestor and `visibility:hidden` ancestor all suppress sr-only descendants.
- Positive cases verify bare absolute offscreen span, `sr-only`, `visually-hidden`, noninteractive no-action semantics, interactive skip link semantics, and no duplicate ancestor label.
- FL floating-layer regression remains green.

Real Electron:
- `npm run readcov` on port 9263: **104 PASS / 0 FAIL**, exit 0.
- `/sr-only.html`: DOM `22/22`, **100%**; AX **100%**; SROMARK present in DOM and AX; DOM includes an independent node with `screen_reader_only`.
- `/hidden.html`: 13/13, 100%; HIDDENMARK absent.
- The other readcov fixtures retain their previous calibrated ranges and all pass.

Full suite:
- `npm test -- --reporter=dot`: **116/116 test files, 2081/2081 tests, exit 0**.
- The first full-suite attempt exposed stale LBL-2; it was corrected as above and the complete suite rerun successfully.

Static checks:
- `git diff --check`: PASS.
- Syntax checks for all five P4 files: PASS.
- Isolated Electron process exited; port 9263 is free.
- No staged paths; branch/HEAD unchanged.

## P4 SHA-256

- `src/preload/extractor.cjs`: `3ed2de26727be532ad4fd18c56c011e51c906ad05e2a2131c10184f336a68c6f`
- `tests/test_semantic_extractor.js`: `52953d9243a0b679f6b6742b1cdd01f6d34304d2a9792597b351fc5099055f32`
- `e2e/readcov_ws.cjs`: `fd0d8f1ab1b73e0b8332b78ed1424927d7d9c38c44c161176f3753cea1698e54`
- `tests/test_doc_coverage.js`: `5e57510a0c1e57895c331ba3f5cc449ccbb1528efec30d957cd08dd4561fb504`
- `tests/test_label_rendered_text.js`: `1bb3eb1173bbb58c89fbdfa7a7745e0cfab40463e1c95be4f2404c91037cec50`

## Remaining

P4 closes the sr-only DOM coverage residual. P5 remains: independent crash/restart durability validation for ER-010B reservations, markers and terminal verdicts. Campaign/marker durability stays UNVERIFIED until P5 has durable process-kill/restart evidence.