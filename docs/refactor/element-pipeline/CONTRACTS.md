# Contracts — Accepted Observation Preservation Register

Status: ER-001 through ER-008 accepted. ER-007 frame-read outcome/timeout behavior and ER-008 DOM/AX source, context, failure and modal semantics passed independent implementation review and controller acceptance. ER-008 correction resolved three implementation findings under exact five-path Authorization 02; see evidence/ER-008/ACCEPTANCE-CHECKPOINT-01.md. Focused tests pass 388/388; local Electron suites pass 263/263; full suite has 1961 passes and the same four inherited ER-007 baseline failures. ER-009 architecture review is accepted after applying the required Charter clarification; no standalone Tree Service or Frame Coordinator module is introduced. Both ER-008 implementation authorizations are closed; no staging/commit/branch movement is authorized.
No tree contract may be changed during a STRUCTURAL task.

## 1. Caller-facing result envelopes

| Path | Success | Failure | Notes |
|---|---|---|---|
| DOM getTree() | {tree, context} | fallback tree + context.read_ok:false / read_error | Preserve preload IPC correlation and 5s read timeout |
| AX getTreeViaAx() | {tree, context}; AX diff may return {tree:null,context:null,diff} | {tree:null,context:null,error} or thrown non-deadline error | ER-007 adds the shared 15s per-call frame-stage budget after main AX acquisition; the implemented frame-stage failure path preserves the main AX tree; diff envelope unchanged. Accepted after independent implementation review; see evidence/ER-007/IMPLEMENTATION-REVIEW-01.md |
| Focused DOM read | tree pruned by treeFocus.focusOnly | existing DOM failure envelope | focused_only is not implemented in AX path |
| Interactive subset | pruned tree or original tree fallback | path-specific empty/null behavior | DOM getTree uses the shared pruneInteractiveTree(res.tree) || res.tree path; AX getTreeViaAx uses the AX-specific axExtractor.filterInteractive(main.tree) adapter and can return tree:null. This source-aware asymmetry is intentional and must not be unified by structural work |
| AX diff | full AX acquisition, then Map delta | current cache behavior | Do not call it incremental acquisition |

## 2. Node fields

Before ER-004/ER-005/ER-006, preserve:
- id, role, label, states, actions, bounds, children;
- url, src, editor_type, value and value-fetch references;
- backendDOMNodeId when present internally;
- focused and root focused_element_id;
- _debug layer/version where existing consumers/tests rely on it;
- coverage/context fields and path-specific field absence.

No task may remove or rename a field merely because it appears internal. Search consumers and tests first.

## 3. Frame identity and merge contract

- Main-frame DOM refs use the existing data-ai-id / e:{tag}-{seq} rules.
- AX refs use ax-{backendDOMNodeId} and are materialized lazily.
- Frame-local refs use axf-{frameSeq}-{idx}.
- Frame gate refs use frame-{N}; a gate is a synthetic node, not a DOM element.
- Frame order is the current framesInSubtree enumeration order excluding main frame.
- Frame sequence increments before attempting each non-main frame read; a thrown read or null DTO consumes that sequence. Later frame gates retain their original enumeration index and must not be renumbered to fill a gap. ER-003 must cover this.
- A frame gate retains current role, key/id, label, visible state, empty actions, zero bounds, optional absolute src, and lifted child order.
- The merge helper keeps non-generic actionable nodes and the current CONTENT_ROLES set. Do not alter this predicate in a structural extraction.
- mergeFrameTrees is a pure transform over normalized trees and frame DTOs; it does not prove a frame is an OOPIF.

## 4. Interactive filter contract

Current filterInteractive includes two logically different behaviors:
1. source-neutral pruning: keep nodes with actions/editor/url or retained descendants; preserve wrapper containers;
2. AX-specific label restoration: for ROW_ROLES, if the retained row label is empty, find StaticText / InlineTextBox descendants and promote text (max 120 chars).

ER-005 may separate those policies only if:
- AX output remains byte/shape equivalent for existing fixtures;
- DOM output remains equivalent to the old filter on DOM-produced fixtures;
- AX role-specific text promotion is not silently applied to DOM nodes.

## 5. AX snapshot / diff contract

- On the first AX mode:diff call where there is no prior non-empty cache, PageManager stores the new lite snapshot and returns the normal full AX result; a delta is returned only when a previous cache exists and has size > 0.
- When a delta is returned, PageManager updates _axDiffCache for the tab before returning {tree:null, context:null, diff}. ER-003 must freeze both the envelope and this cache-write ordering.

- liteSnapshot(rawNodes) is AX-specific: it consumes raw AXNodes and keys the Map by backendDOMNodeId.
- Production PageManager diff currently builds a Map through _liteFromTree on normalized nodes, then calls diffLite.
- diffLite(prevLite, newLite) returns {revealed, hidden}; insertion order follows the source Maps.
- liteSnapshot is currently referenced by tests/test_ax_extractor.js, not by production callers.
- tree_diff.cjs is a separate DOM ui.peek diff with bounds-based identity remapping; it is not interchangeable with diffLite.

## 6. Context differences that remain frozen for structural work

- AX context currently begins with modals, session, stats.
- PageManager supplements selected missing DOM context keys, but not modals.
- DOM modals can include buttons, fields and errors; AX modals currently provide buttons only.
- focused_only is accepted by transport schema but ignored by AX path.
- The AX path's selected patch list and non-overwrite rule remain unchanged during structural work.
- Any modal/focus/context parity improvement is a separately approved BEHAVIORAL task.

## 7. Failure / partial-read semantics

- Empty tree, inaccessible frame, failed read, timed-out read and partial tree are different states.
- Do not turn an exception into an empty success.
- Do not change swallowed frame errors or introduce status fields without a task-specific behavior contract.
- opaque marks parent-preload contentDocument unreadability; it does not alone prove cross-process renderer topology.

## 8. Ref and cache ownership

- Ref epoch is per-tab and currently advanced on DOM getTree, not AX getTreeViaAx.
- AX diff cache is per-tab and cleaned on tab teardown.
- Frame gate sequence is local to the read and preserves enumeration order.
- Any newly introduced per-tab Map/Set must be added to tab_state.cjs and its completeness tests.

## 9. Structural task rule

Structural tasks must show exact old/new equivalence for affected outputs and preserve the above contracts. A desired behavior change requires a separate BEHAVIORAL task with a failing reproduction test first.
