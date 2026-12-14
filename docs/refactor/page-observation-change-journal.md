# Page Observation Version and Change Journal

- Status: frozen implementation contract
- Baseline: AI Browser 3.0.0, local main `9d1ae31`
- Purpose: make Agent observations versioned, preserve meaningful changes between reads, and validate observation freshness before an action is dispatched.
- Architectural boundary: reuse the existing MutationObserver, `ai:event` IPC, semantic DOM/AX tree, `executeAction` wrapper, and per-tab lifecycle. Do not create a second page-observation engine.

## 1. Problem statement

Today `get_tree` returns a semantic tree, `watcher.cjs` emits some mutation events, `ui.snapshot/ui.diff` compares caller-supplied JavaScript values, and `executeAction` dispatches actions. These mechanisms are independent:

- the watcher batches mutations for 500ms and polls likely notices at 1s/5s;
- the main process broadcasts events only to subscribers and retains no per-tab journal;
- a tree read has no page observation identity or event cursor;
- `ref_epoch` advances on every tree read and therefore is not a content version;
- `ui.snapshot/ui.diff` is a separate user-defined effect-verification facility;
- an action cannot state which tree observation it was based on.

This creates a time-of-check/time-of-use gap: an Agent can act using an observation that became stale, and a short-lived notice can appear and disappear between reads without being retained.

## 2. Core model

The model is deliberately small:

1. **Observation** — an immutable record identifying one full semantic tree returned to an Agent.
2. **Change Journal** — a bounded, per-tab ordered record of meaningful events that happened after observations.
3. **Action Guard** — a pre-dispatch check that compares an optional `based_on` observation with the current document and journal.

The data relationship is:

`Observation → Change Journal → Conditional Action`

The browser reports facts; PageManager maintains the per-tab history and validates the action precondition; the Agent interprets the changes and decides what to do next.

## 3. Observation contract

A successful **full** `get_tree` (DOM or AX) includes:

```json
{
  "observation": {
    "id": "opaque-observation-id",
    "document_epoch": 4,
    "semantic_revision": 17,
    "event_cursor": 31,
    "snapshot_hash": "sha256:...",
    "captured_at": "...",
    "watcher_ready": true,
    "coverage": "main-document-mutations; all-frame-document-navigation"
  }
}
```

- `id` is an opaque server-issued token, bound to one tab and the exact WebContents object. It is not a client-computable hash and cannot be transferred to another tab or a replacement WebContents.
- `document_epoch` increases whenever any frame commits a replacement Document. It invalidates observations that could refer to an old document/frame graph.
- Same-document URL transitions (for example, `history.pushState`) create a journal event and advance `semantic_revision`, but do not replace the Document epoch.
- `semantic_revision` advances when the journal records a meaningful semantic/interaction/notice event. It does not advance for classified volatile activity.
- `event_cursor` is the highest journal sequence included in the observation.
- `snapshot_hash` is calculated once at tree-read time from a canonical semantic projection. It includes stable element identity, role, label/text, states/actions, and child identity/structure; it excludes geometry, coordinates, bounds, paint/compositor state, all form-control values, and descendants marked `volatile`. Parent aggregated text is filtered at volatile descendant boundaries only where such a region exists. It is a fingerprint of the tree returned at that read, not a continuously recomputed global hash and not the freshness authority by itself.
- `watcher_ready` states whether the main-document observer was installed when the observation was issued. A token created before tracking is ready cannot authorize an action.
- `coverage` is explicit: DOM mutation tracking covers the preload-observed main document; any frame Document replacement invalidates the page-wide observation. Do not claim that arbitrary cross-origin/OOPIF subframe mutations are continuously observed. The bridge starts tracking after `DOMContentLoaded` (100ms), not after the load event; a token captured before the watcher-ready event cannot authorize actions.

Incremental AX `mode:"diff"` responses that do not contain a full tree do not mint a new observation token. The Agent keeps its prior token and uses `browse_get_tree {changes_since:<event_cursor>}` until it requests a new full tree.

## 4. Change Journal contract

The journal is per tab and exact WebContents identity. It is populated regardless of whether a client subscribed to push events. Existing WebSocket subscription/broadcast events remain available.

Each entry contains a monotonic per-tab `cursor`, a bounded `type`, timestamp, and only the metadata needed to explain the change. The journal retains at most 128 entries. Observation tokens are retained at most 32 per tab. Cursor reads return at most 32 events per call with `has_more` and a `next_cursor` pointing to the last returned entry. Both limits are fixed and tested. The latest semantic reconciliation baseline is retained for up to 8 tree projections (for example, `dom:interactive`, `dom:full`, and `ax:full`) so switching between projections is not interpreted as content removal.

Journal event types:

- `document_replaced`: a frame committed a new Document; includes frame identity metadata when available.
- `url_changed`: same-document navigation/URL transition.
- `target_state_changed`: a relevant native/ARIA state attribute changed on a `data-ai-id` element.
- `content_changed`: text or child structure changed; includes parent/target identity and bounded added/removed IDs/counts, not arbitrary page text.
- `focus_changed`: focus moved to/from a known target; no input value is included.
- `notice`: a visible/semantic alert, status, live-region, validation or recognized toast appeared/changed. A bounded text snippet and severity are captured at mutation time. The event remains in the journal after the DOM node disappears.
- Volatile activity is not journaled by default; this avoids turning a high-frequency diagnostic counter into another change stream.

### Meaningful-change policy

Observe semantic and interaction facts, not every DOM mutation:

- track native state (`disabled`, `checked`, `selected`, `open`, `hidden`, `readonly`, `required`), ARIA state/name/relationship attributes (`aria-disabled`, `aria-expanded`, `aria-labelledby`, `aria-describedby`, `aria-controls`, `aria-haspopup`, etc.), role, and semantic attributes such as href/type/name/placeholder/title/src;
- observe `characterData`, child additions/removals, focus changes, and input/change events (never store the actual typed value);
- inspect mutation records immediately in the MutationObserver callback, so a 300–500ms notice can be captured before its node disappears;
- preserve existing legacy `state_changed`, `message_appeared`, captcha and JS-error event contracts.

Do not record raw input values, password contents, full HTML, or unbounded page text. Notice text is capped (240 characters); event count and arrays are capped.

### Volatile-region policy

Do not advance the semantic revision for mutations within high-confidence volatile regions:

- `video`, `audio`, `canvas`;
- `[data-ai-volatile]`;
- `[aria-roledescription="carousel"]`;
- a short, explicit allowlist of common carousel track roots (for example, Swiper/Slick/Splide/Owl tracks).

The existing DOM/AX semantic tree marks high-confidence volatile nodes, so both watcher classification and snapshot hashing/reconciliation share the same boundary. DOM parent text aggregation excludes only volatile descendants when present; ordinary elements keep the native `innerText` path. Nodes and IDs remain available as action targets even though their changing content is excluded from semantic revisions. Interaction-state attribute changes inside a volatile region are still journaled. CSS animation frames and video playback generally do not create DOM mutation records and need no polling. Explicit alert/live-region semantics take precedence over volatile suppression so a genuine error/notice is not silently discarded.

There is no universal browser signal that identifies every custom carousel or ticker. Unmarked custom widgets remain `unknown`; do not silently classify every repeated list mutation as volatile. This boundary is explicit and covered by tests for the high-confidence markers.

## 5. Reading changes

A read-only WS `ui.get_changes { since, tab? }` returns ordered journal entries after `since`, `next_cursor`, current `document_epoch`/`semantic_revision`, and `history_truncated`. MCP uses the existing `browse_get_tree { changes_since:<event_cursor>, tab? }` surface for the same result; when `changes_since` is supplied it returns changes instead of a tree. This preserves the fixed 18-tool / 17,200-byte MCP schema budget.

If `since` predates the retained journal, `history_truncated=true` and `resync_required=true`; the caller must obtain a new full tree. The server never pretends a truncated journal is complete.

Realtime WebSocket clients can also subscribe to `observation_change` and `notice_appeared`. Polling remains available for MCP clients that do not consume server-initiated event notifications.

## 6. Conditional action contract

`browse_act` / `ui.act` accepts optional `based_on`, the `observation.id` returned by `browse_get_tree`.

When supplied, the action wrapper performs a first check **before draft accounting or startup privilege changes**, then repeats the flush/check immediately before entering the internal action dispatcher. The second check closes mutations that arrive during dialog arming, probes, or the input gate. The first check uses this sequence:

1. Verify the token exists, is retained, belongs to the requested tab, and refers to the current WebContents.
2. Flush pending records from the renderer's existing MutationObserver and wait for the ordered IPC acknowledgement. This closes the gap between a queued mutation batch and the action check.
3. Verify the observer is ready, the Document epoch is unchanged, and the journal cursor has not fallen behind the token's cursor.
4. Read all retained entries after the token cursor and classify their impact on this action.

Results:

| `observation_check.status` | Meaning | Action dispatch |
|---|---|---|
| `fresh` | No meaningful changes since the observation | continue |
| `changed` | Changes occurred, but none invalidated this target/action precondition | continue and return bounded changes |
| `stale` | Document changed, tracking unavailable, history/token expired, an unread notice appeared, target identity/state/content changed, or focus changed before `press` | reject before dispatch |

A target is affected when its ID appears as a changed target, removed ID, or relevant descendant reference in the journal. A native/ARIA interaction-state change on an ancestor also invalidates descendants; a sibling insertion into a common parent does not invalidate every other child. Large added/removed subtrees cap target IDs at 24; if identity enumeration overflows, the event is marked document-scope and fails closed. A new notice always requires Agent attention and blocks the next based-on action until a fresh observation is obtained. For `press`, a focus change is stale because the key recipient may have changed. Other unrelated changes are reported but do not automatically block an unaffected target.

A stale response includes:

- `success:false`, `dispatched:false`;
- `observation_check.status:"stale"`, a stable reason code, and bounded changes;
- existing action/effect semantics (`effect_state:"none"`, `retry:"refresh_observation"`).

No retry, auto-refresh, auto-click, or automatic Agent decision occurs. The Agent reads the changes, gets a fresh tree if appropriate, and decides what to do.

### Compatibility

`based_on` is optional for API compatibility with existing scripts and clients. Calls without it retain current behavior and are not protected by this freshness contract. MCP instructions and tool descriptions make passing `based_on` the required normal workflow for Agents. To read changes over MCP, reuse `browse_get_tree` with `changes_since`; no 19th tool is added. The guard must never silently claim that an unversioned action was checked.

`browse_fill` internally reads its own tree; it should carry that fresh observation into its internal `setContent` action so the read/act sequence is guarded without changing the public fill API.

## 7. Lifecycle and isolation

- State is keyed by tab and tied to the exact WebContents object; when a tab ID is reused with a different WebContents, old observation state is never inherited.
- Tab close clears the journal and observation-token cache via the existing `tab_state.cjs` per-tab cleanup registry.
- Different Agent tabs have separate state/journals. Existing WS session-to-tab routing remains authoritative.
- Any frame Document replacement advances the page-wide epoch conservatively; this may invalidate a token even if the changed frame is unrelated. This is safer than allowing an old merged-tree observation to cross a frame replacement.
- The preload observer currently covers the main Document. Cross-origin/OOPIF subframe DOM mutations are not claimed as covered in this release; frame navigation still invalidates the whole observation.

## 8. Explicit non-goals

- No full-page hash recomputation per mutation, Merkle tree, per-node version graph, 100ms polling, or periodic screenshot comparison.
- No attempt to infer every arbitrary carousel from appearance or repeated mutations.
- No compositor/CSS stacking reconstruction, page reload strategy, blank-page changes, Hit Test changes, Auth Surface changes, or changes to `ui.snapshot/ui.diff`.
- No automatic retry or silent re-read when an Agent's observation is stale.
- No business-action success inference; existing `effect_state` and read-back verification remain authoritative for whether an operation took effect.

## 9. Acceptance matrix

| Scenario | Expected result |
|---|---|
| Repeated full tree reads, no meaningful changes | Same semantic hash/revision; fresh opaque observation IDs |
| Geometry-only movement/scroll | No semantic revision; hash unchanged |
| Text/child structure or semantic attribute changes | Journal entry and semantic revision advance |
| 300–500ms alert/toast appears then disappears | Notice entry is still readable by cursor |
| Video/canvas/marked carousel changes | No semantic revision or snapshot-hash increase; target IDs remain addressable |
| Interaction-state attribute changes inside a volatile region | Journaled and can invalidate that target |
| Very large removed subtree exceeds ID cap | Document-scope event; old observations fail closed |
| Switch DOM full/interactive/AX tree projections | Independent baselines; no false deletion event |
| Main or child frame navigates to a new Document | document epoch increases; old observation stale |
| SPA `pushState` URL transition | `url_changed` event; semantic revision increases; old action sees the event |
| Action based on unchanged observation | Normal dispatch; `fresh` |
| Unrelated area changes | Dispatch continues with `changed` summary |
| Target removed/disabled/renamed after observation | Stale rejection before input |
| Notice appears after observation | Stale rejection; notice text returned |
| Focus moves before `press` | Stale rejection before key input |
| Event history overflows | Explicit truncation; fail closed for old observation |
| Unknown/evicted/cross-tab token | Reject before dispatch |
| Action without `based_on` | Legacy behavior, explicitly unguarded |
| Tab closes and numeric ID is reused | Old token cannot authorize new WebContents |

## 10. Change control

The contract is frozen for this implementation. If a test or real-browser observation proves a listed assumption wrong, record the evidence in `.planning/2026-12-14-page-observation-journal/findings.md` and amend this document before changing scope. Otherwise, do not add features or refactor neighboring systems.


## 11. Implementation and acceptance record (2026-12-14)

### Landed implementation

- Reuses the existing preload MutationObserver, `ai:event` IPC, DOM/AX trees, PageManager action wrapper, and tab-state cleanup registry. No second observer or page-state engine was added.
- The existing 500ms `state_changed` compatibility event remains; the observation journal signal is emitted from the same MutationObserver callback. The legacy 1s/5s message scan remains for old event consumers, while the new notice capture does not wait for it.
- Main-document tracking begins 100ms after `DOMContentLoaded`. Watcher-ready and pre-action flush use a request-ID-bound IPC acknowledgement from the exact WebContents; events precede their ACK from the same sender.
- Full DOM and AX trees receive separate observation tokens. Full/interactive/AX semantic baselines are retained per projection (maximum 8), so changing the requested projection does not create false deletion/reconciliation events. AX diff-only responses do not issue tokens.
- Semantic target fingerprints are local and bounded; observation tokens retain a parent map rather than duplicating a second semantic tree. Snapshot reconciliation is capped at 8192 nodes; overflow emits a document-scope event and fails closed.
- High-confidence volatile markers are carried in the existing DOM/AX semantic tree. Parent text aggregation is filtered only across explicitly volatile descendants; ordinary content keeps its previous text path. The watcher suppresses volatile content/structure mutations but still records interaction-state attributes inside volatile areas.
- Event journal is 128 entries per exact WebContents; observation token cache is 32 per tab; each `get_changes` page is 32 events. Short notices are capped at 240 characters. Input values/password contents are never retained.
- `executeAction` performs the observation guard before side-effect bookkeeping and again immediately before the internal dispatcher. Stale actions return `success:false`, `dispatched:false`, `effect_state:"none"`, and `retry:"refresh_observation"`. Legacy calls without `based_on` remain unguarded/backward-compatible.
- WS exposes `ui.get_changes`. MCP reuses `browse_get_tree {changes_since:<cursor>}` instead of adding another tool, because the repository enforces a fixed 18-tool / 17,200-byte MCP schema budget. `browse_act.based_on` is passed through to the same PageManager guard.

### Automated verification

- Full Vitest: **119 files passed, 2208 tests passed**.
- Existing isolated Electron E2E: window-open **30/30**, lifecycle **9/9**, API contract **10/10**, mouse/drag/wheel/keyboard interaction **31/31**.
- New `e2e/observation_ws.cjs`: **16/16** passed, including a 300ms alert that disappears before the legacy notice poll, volatile DOM change with unchanged journal/hash/revision, unrelated change allow, target/focus/SPA/document stale rejection, and cursor read.
- Targeted PageManager/watcher/module/MCP/DOM/AX tests pass; final full suite above includes the final change.
- MCP budget: **18 tools / 17,158 bytes**, instructions **1,482 / 1,500 characters**, and no tool description at or above 200 characters.
- `node --check` passed for all modified runtime files and the new E2E. `git diff --check` passed.
- `npm pack --dry-run`: **132 entries**, all new runtime source files included. The architecture document is intentionally not in the npm archive under the existing `package.json.files` whitelist; it is versioned in Git.

### Explicit limitations

- MutationObserver coverage is the main document in each preload context. Cross-origin/OOPIF subframe DOM mutations are not streamed; a frame Document replacement still advances the page-wide document epoch and invalidates observations.
- Arbitrary unmarked custom carousels/tickers cannot be reliably inferred from a universal browser API. Only explicit data/ARIA markers, media tags, and a bounded known track-class list are suppressed.
- AX volatile recognition is limited to roles/roledescription exposed by Chromium's AX tree.
- Notice capture is best-effort for ARIA alert/status/live regions and bounded common toast patterns. Non-semantic, unmarked transient UI cannot be guaranteed to be detected on every site.
- Calls without `based_on` remain compatible but are not freshness-protected. Agent instructions recommend the token for normal actions.

### Source-runtime smoke test — Synology DSM (2026-12-14)

- Restarted the project source runtime from the merged local `main` branch, preserving the existing `/Users/Zhuanz/.ai-browser` userData directory.
- The DSM tab remained authenticated by its existing auth-cookie heuristic. The AX shared-folder tree returned 13 options with available bounds; `docker` remained selected; the observation token was present and `watcher_ready=true`.
- `ui.get_changes` from the just-issued tree cursor returned a valid journal response. A normal click on the already-selected `docker` row with `based_on` from that observation was authorized (`observation_check.allowed=true`). No save, delete, permission change, or other server-side configuration action was performed. Final auth remained logged in and no dialog remained.
