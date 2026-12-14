# Findings — Page Observation Version + Change Journal

## Baseline
- Main repo: `/Users/Zhuanz/Documents/trae_projects/ai-browser`; branch `main`; HEAD `9d1ae31`; clean; ahead of `origin/main` by 6; not pushed.
- Isolated worktree: `/Users/Zhuanz/Documents/trae_projects/ai-browser-observation-version`; branch `feat/page-observation-change-journal-20261214`; based on `9d1ae31`.
- Existing runtime: source Electron PID `13272`, port `9223`, userData `/Users/Zhuanz/.ai-browser`, build ID begins `007f4549`. Do not alter the original worktree while isolated branch is active.

## Existing components and evidence
- `src/preload/watcher.cjs` already has a single MutationObserver. It observes `childList`, subtree and selected attrs (`disabled`, `class`, `open`, `checked`, `aria-expanded`, `aria-selected`, `hidden`, `value`, `readonly`). It batches generic changes behind a **500ms** timer. `characterData` is not observed. Notice scanning (`scanMessages`) runs after 1s and every **5s**, so a sub-500ms notice can vanish before it is sampled.
- `src/preload/bridge.cjs` starts watchers 100ms after `window.load` / `readyState=complete`; it pushes events with `ipcRenderer.send('ai:event')`.
- `PageManager._setupIPC` receives `ai:event`, associates it with a tab via exact WebContents, records captcha metadata, and only broadcasts the event to active subscribers. It does not retain a per-tab change journal, cursor or semantic revision.
- `PageManager.getTree` creates a new semantic tree and updates `_refTracker` through `_noteTreeRefs`; `ref_epoch.js` is a per-read tree epoch, not a page-content revision. `getTreeViaAx` has its own tree path and stable AX IDs are materialized as `data-ai-id` via `axExtractor.ensureHandles`.
- `ui.snapshot/ui.diff` already stores user-provided JS snapshots in `_snapshots`, compares arbitrary JSON values, and is bounded/LRU. It is explicitly an effect-verification primitive, not tied to semantic trees or watcher events; do not replace or repurpose it.
- AX diff (`_axDiffCache`) is a separate incremental-tree optimization, not a durable event history.
- `PageManager.executeAction` is the single wrapper for all actions and calls `_executeActionInner` within it. This is the correct single pre-dispatch guard point; avoid inserting checks into 30+ action branches.
- WebContents lifecycle has `did-frame-navigate` (currently used for captcha/previous URL) and `did-navigate`; add one document/frame epoch event at the existing lifecycle hook. `did-navigate-in-page` is available for same-document URL transitions.
- `browse_get_tree` and `browse_act` are the existing MCP contracts. `browse_act` input params are grouped/flattened through `mcp_args.js`; `browse_get_tree` returns PageManager `getTree/getTreeViaAx` output. MCP has no durable `browse_changes` tool yet; WS subscriptions alone do not guarantee an MCP stdio caller can pull events.
- Existing `ui.subscribe` remains as realtime push for WS clients; adding a bounded poll/read API is still necessary for Agent callers that don't subscribe.
- `src/shared/tab_state.cjs` has a strict `PER_TAB` completeness test; a new `_observationStates` map must be registered there.

## Architecture implications
- Observation version must be distinct from `_refTracker.epoch` (the latter increments on every tree read, even if content is unchanged).
- A single opaque observation id can reference a bounded stored record containing tab ID, exact WebContents identity, document epoch, semantic revision, event cursor, snapshot hash, and capture time. No need for a Merkle tree or a mutable client-supplied hash.
- The semantic hash is computed only on full tree reads, from semantic fields (identity, role, label/text, states/actions, children); exclude geometry/layout bounds so scrolling and resizing do not invalidate semantics. The hash is informational/provenance; event cursor is the history proof.
- Bounded journal per tab (128) and observation IDs (32) avoids unbounded session memory. If history/token is evicted, do not silently accept: return explicit stale/unknown and fail closed for actions that supplied `based_on`.
- The journal is populated regardless of `ui.subscribe`; existing broadcast continues unchanged.
- Explicit high-confidence volatile areas only: video/audio/canvas, `[data-ai-volatile]`, `aria-roledescription=carousel`, and a short allowlist of common carousel track classes. Generic unlabeled carousel detection is not universally solvable; keep this limitation explicit.
- Important notices are copied at mutation time into the journal (bounded text snippet) before their DOM nodes disappear. Do not rely on periodic scans for this.
- Main-frame preload MutationObserver coverage is narrower than the merged DOM/AX tree's OOPIF coverage. Expose coverage explicitly; any frame navigation advances a page-wide document epoch to invalidate old observations. Do not claim every cross-origin subframe mutation is observed.

## Non-goals
- No global full-page hash on every DOM mutation.
- No Merkle tree, per-node permanent version graph, or periodic whole-page polling.
- No screenshot/paint comparison or change to blank-page classifier.
- No change to Hit Test/Auth Surface, element extraction semantics, snapshot/diff, business effect verification, or compositor layers.
- No auto-retry, auto-refresh or auto-action when stale; return evidence and let the Agent decide.


## Evidence-based volatile boundary correction
- Added an E2E assertion that after changing text inside `[data-ai-volatile]` and an `aria-roledescription=carousel` track, both the journal and a subsequent full-tree `snapshot_hash` / semantic revision must remain unchanged.
- This exposed a real gap: watcher event suppression worked, but full-tree fingerprinting still saw the slide text and advanced the semantic revision (`events=0` but `revision 1 → 2`).
- Required correction: annotate volatile semantic nodes in the existing DOM extractor and AX nodes where AX exposes roledescription/media roles; the existing semantic hash and reconciliation skip those marked subtrees. No second observer or polling was introduced.
- Snapshot reconciliation now has an explicit 8192-node cap; the previous 512 limit would fail closed on normal large pages such as the 2,270-node DSM tree. Per-observation target ancestry is compressed to one parent map rather than multiple per-node maps.


## MCP schema budget evidence and adjustment
- First full Vitest run passed 118/119 files and 2204/2206 tests. The only failures were `tests/test_api_budget.js`: MCP tool count 19 > 18 and schema size 17,813 B > 17,200 B. All implementation, watcher, PageManager, and integration tests in that run passed.
- This is a hard existing product constraint, not a test to relax. Remove the standalone MCP `browse_changes` tool. Retain the independent WS `ui.get_changes` endpoint and route MCP journal reads through the existing `browse_get_tree` tool with an optional `changes_since` cursor. `browse_get_tree` then returns the journal page instead of a tree when that option is supplied. Keep `browse_act.based_on`.

## Live source-runtime DSM smoke
- Restarted the merged source build while retaining the existing userData. Real DSM auth remained valid; AX tree reported 13 shared-folder rows, `docker` selected, and a ready observation token.
- Read the change journal from the issued cursor. A non-destructive click on the already-selected docker row using `based_on` was accepted by the observation guard. No save/delete/configuration operation occurred; final state had no dialog and retained the logged-in heuristic.
