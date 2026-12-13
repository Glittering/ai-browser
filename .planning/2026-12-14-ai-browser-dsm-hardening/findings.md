# Findings — DSM Readiness & AX Geometry

## Established runtime evidence (2026-12-14)
- AI Browser 3.0.0 source runtime: PID 55829, root `/Users/Zhuanz/Documents/trae_projects/ai-browser`, branch main HEAD e75e60f, runtime build ID `d0d5aee5f1b5c417c01963e059d895ea13f82e5bfa5853650fc510dbe47e3469`, WS 9223.
- DSM tab 2 (existing WebContents) shared-folder entry click was rejected twice as `unavailable_before_dispatch`; no pointer event was sent.
- Fresh tab 3, same DSM auth cookie, opened Control Panel and Shared Folder successfully with trusted clicks.
- Tab 2 still returns a complete default DOM tree and `auth_state.logged_in=true`; it is not a generally dead renderer.
- User-data logs inspected; no useful `cdp_*` failure events were found for this test window. Therefore actual `_ensurePageReady` reason is not yet known.
- `_ensurePageReady` already returns detailed reasons (`no-view`, `wc-unknown`, `arming-unavailable`, `view-replaced`, `entry-not-owned`, `listener-missing`, `page-poisoned`, `page-enabling`, `page-not-acked`, `page-not-confirmed`, `dialog-not-watched`, `detached`, `ready-check-failed`), but `_targetAwareGate` collapses all not-ready results to `'closed'`, and click response emits only generic `unavailable_before_dispatch`.
- Must surface a bounded reason before changing lifecycle semantics. Keep fail-closed behavior.

## Established AX geometry root cause
- `src/main/axExtractor.js` `build()` reads `node.bounds.{x,y,width,height}`.
- Chromium CDP `Accessibility.AXNode` schema does not include `bounds`; the node includes `backendDOMNodeId` and semantic fields. Thus zero bounds are expected from current input, not a Synology quirk.
- `axRaw()` already calls `DOM.getDocument({depth:0,pierce:true})`, so DOM backend node IDs are available for geometry enrichment.
- Geometry should be obtained with DOM-domain methods (e.g. `DOM.getBoxModel` / `DOM.getContentQuads`) for selected nodes, using bounded concurrency and explicit failure handling. Never derive geometry from labels or guess.
- `axExtractor` read path currently normalizes the full AX tree and returns it; no geometry enrichment exists. Need inspect `_finishAxTree` and tests before selecting API/placement.
- `getTreeViaAx` is a read layer. Geometry enrichment must remain read-only and not stamp `data-ai-id` or send Input events.

## Product/runtime acceptance from previous turn
- DSM logged-in session retained in tabs 2 and 3; tab 3 active on Shared Folder list.
- Shared Folder list had 13 projects and filter `docker` round-trip worked. No settings were changed and no folder deleted.
- A DSM delete feasibility modal appeared unexpectedly during exploration, then was safely dismissed through the actual Cancel button; its cause remains unknown. Avoid actions that open delete dialogs during further validation.

## Constraints
- Do not add DSM-specific logic.
- Do not weaken trusted-only click or Page Ready ownership rules.
- No automatic retries of uncertain clicks.

## Implemented in isolated branch (2026-12-14)
- Click path can opt into a structured Ready decision; `unavailable_before_dispatch` remains unchanged and fail-closed, while `readiness_reason` exposes the bounded reason (e.g. `detached`, `dialog-not-watched`, `page-poisoned`, `page-enabling`, `entry-not-owned`). No pointer/preload action occurs when closed.
- Every owned CDP entry now registers a `detach` listener before publication. An external detach invalidates only that exact `(tabId, entry, wc, wcId, generation)` ownership record, removes message+detach listeners, clears its watch/arming records, and retires without a second `debugger.detach()` call. Pending attempts remain owned until their existing cleanup path settles. Next independent Ready request may attach a new entry.
- Stale detach callbacks are identity-guarded and cannot retire a replacement entry on the same WebContents.
- AX geometry is fetched read-only via `DOM.getBoxModel({backendNodeId})` for at most 512 AX nodes with concurrency 8. Border quad is preferred, content quad fallback is supported; unavailable/non-layout/over-cap nodes are explicitly marked `bounds_status=unavailable|not_requested`, with zero bounds rather than guessed coordinates.
- DOM semantic extraction now promotes repeated sibling text-only `div`/`span` leaves under non-semantic layout containers to read-only `role=text` nodes. It does not duplicate labels already owned by semantic ancestors, preserves pointer/ARIA/native action targets, excludes error/toast/alert classes, and leaves isolated decorative spans out of the tree.
- `auth_wall` now recognizes explicit expired-session copy (Chinese and English) as a hard wall, overriding stale auth-cookie evidence. Generic “please log in” guidance alone is not enough. Preload passes only the first 20k chars of body text to the detector.

## Validation evidence
- RED→GREEN: Ready reason passthrough test; unexpected debugger detach/rebuild test; stale detach callback identity test; AX geometry enrichment and unavailable geometry tests; text-leaf and exclusion tests; explicit expired-session auth-wall tests.
- Full Vitest at 02:21: all 551 suites / 2138 tests passed before the final stale-detach test was added. Re-run final count after this test.
- Real Chromium isolated Electron fixture: AX tree 15/15 nodes had nonzero verified bounds; button bounds `x=8,y=90,w=171,h=22`; DOM tree exposed `docker`, `photo`, and storage text as four read-only text nodes with actual nonzero bounds.
- E2E: `interact_ws.cjs` exit 0; `contract_ws.cjs` 10/10; `lifecycle_ws.cjs` 9/9; `richtext_ws.cjs` 125/125 after excluding error/toast text from leaf promotion. First richtext run was 122/125 because three pre-existing negative-boundary expectations caught the initial broad text promotion; the filter and a regression test were added, and the rerun passed 125/125.
- `git diff --check` passed. Main worktree remains unchanged at `e75e60f`; production Electron PID 55829 was not restarted or modified.

## Runtime caveat
- DSM session has now expired: the current page visibly says “您的登录已失效。请重新登录。” even though the old `auth_state` heuristic still reported `logged_in=true` from a cookie. The new source fixes this false positive; it cannot be observed in the production process until source is merged/restarted. User must log in again before the next real DSM acceptance pass.
- Actual cause of the earlier tab-2 readiness rejection is not yet proven. The new `readiness_reason` and detach listener will expose whether the cause is `detached` or another Ready invariant after the updated source runtime is activated. Do not claim the old-tab issue is fully diagnosed until then.
- Follow-up hardening: confirmed `detach` is the terminal boundary for the entire old CDP session. Its pending attempts are marked abandoned and cleared, Page ACK/domain/poison state is cleared, and an in-flight arming waiter resolves `false` immediately. This prevents a never-settling old `Page.enable` from pinning `_cdpEntriesByWc` and blocking a new attachment. A late old ACK cannot claim the new entry.
- Final verification after pending-session terminalization: full Vitest 551/551 suites, 2140/2140 tests passed. Real Electron E2E: window-open/popup 30/30, lifecycle 9/9, contract 10/10, richtext 125/125, interact script exit 0. No failures in the final runs.

## Follow-up discovered during live DSM acceptance
- The AX tree does contain all 13 DSM shared-folder rows as `role=option` nodes and, after DOM box-model enrichment, supplies verified nonzero coordinates for them. The remaining blocker was action semantics: `axExtractor.actionsFor()` omitted `option`, while the DOM extractor's ARIA widget table correctly advertised `click/focus`. This is a second DOM-vs-AX drift.
- Added `src/shared/aria_widget_actions.cjs` as the single source of truth for ARIA widget role actions; both DOM and AX extractors now consume it. `option` and related widget roles advertise the same actions on both paths. Added paired tests for DOM and AX `role=option`.
