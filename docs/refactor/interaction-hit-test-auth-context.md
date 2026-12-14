# Interaction Hit Test and Authentication Surface Contract

- Status: implementation contract, frozen for this change
- Baseline: AI Browser 3.0.0, mainline commit `52c8937`
- Scope: explain actual pointer blockers and stop password-field false positives
- Non-goal: rebuild Chromium rendering or stacking systems

## 1. First principles

The browser already owns layout, paint, clipping, transforms, stacking contexts, Shadow DOM hit testing, and pointer targeting. AI Browser must not reimplement those algorithms from CSS properties.

The division of responsibility is:

1. Chromium determines what is actually hit at a viewport coordinate.
2. AI Browser resolves that DOM node to the existing DOM/AX element identity and returns bounded evidence.
3. The action path revalidates immediately before dispatch and after pointer movement.
4. The Agent interprets the evidence and decides whether to wait, inspect, or choose another action.

A target's existence, semantic role, bounds, native control state, pointer reachability, and business outcome are different facts. They must not collapse into one `clickable` or `enabled` boolean.

## 2. Hit testing: reuse the browser, do not reconstruct rendering

### Existing mechanism retained

`src/shared/hit_point.cjs` already calls `document.elementFromPoint(x, y)` and descends open Shadow Roots with `shadowRoot.elementFromPoint(x, y)`. Both calls use the browser's own hit-testing implementation. It then checks composed ancestry (including `ShadowRoot.host`) to decide whether the requested target receives the event through its own subtree.

Keep this mechanism as the operation authority. Do not replace it with z-index calculations or a hand-built stacking model. A second CDP hit-query API is not added in this phase: the current real DSM failure is already correctly detected by the existing browser hit test, and the missing information is the result detail, not the hit-test algorithm.

### Result contract

The internal probe returns a bounded result:

- `reachable`: the actual deepest hit node is the requested target or a composed descendant of it.
- `occluded`: another element owns the point; the result identifies that actual hit element as the immediate blocker.
- `target_missing`: the target expression no longer resolves.
- `unknown`: no reliable hit node or probe result is available. This is not permission to dispatch.

For a resolved target and hit node, include:

- viewport point `{x, y}`;
- target and actual-hit identity: nearest `data-ai-id`, tag name, DOM id, role, `aria-label`, and title;
- blocker class name, bounded to a small fixed length, when status is `occluded`.

Attribute values are length-bounded. Do not return arbitrary `innerText`, HTML, form values, password values, computed z-index, or a guessed layer number. If there is no semantic `data-ai-id` on the blocker, its tag/id/class/role/accessible label are still useful evidence.

The public click receipt exposes this object as `hit_test` only for blocked or partially applied pre-press failures. Existing `success`, `click_outcome`, `retry`, and `effect_state` semantics remain unchanged.

### Dispatch invariants

1. Keep the existing target-center point for this phase.
2. Probe before dispatch. If `occluded` or `unknown`, do not send any mouse input and return a blocked receipt with evidence.
3. Send `mouseMoved` only after the preflight proves reachability.
4. Re-probe at the same point after `mouseMoved`; hover handlers can add overlays or move content.
5. If the second probe is not `reachable`, do not send `mousePressed` or `mouseReleased`. Return `partial_or_unknown` with the second probe evidence because the preceding move may have run page code.
6. Never retry a click automatically.

`reachable` means only that the pointer event path reaches the requested DOM target. It does not prove the site's business handler will accept the action or that the requested operation committed. The existing effect-state and post-action verification remain responsible for that distinction.

### Deliberate limitation

This phase samples only the current center point. If the center is occluded, report that point's actual blocker; do not claim the entire element is occluded. No multipoint scan or partial-reachability claim is introduced. This can be added only if a real task demonstrates that center-point-only behavior is insufficient and a separate testable contract is approved.

## 3. Rendering-layer non-goals

Do not add any of the following to the normal interaction path:

- CSS `z-index` / stacking-context reconstruction;
- `DOMSnapshot.captureSnapshot` paint-order collection;
- Chromium `LayerTree` / compositor layer enumeration;
- screenshot-to-DOM or screenshot-to-layer reverse engineering;
- a global render-layer graph or a global, continuously refreshed interaction snapshot.

Those mechanisms answer different diagnostic questions. A paint-order index or compositor layer is not equivalent to the node that receives a pointer event. They may be investigated later for a specific rendering/compositor diagnosis, not as a substitute for hit testing.

## 4. Authentication: distinguish credential UI from an authentication wall

### Separate facts

- `auth_surface`: a credential-entry surface is actually visible in the current viewport, with its classification and evidence.
- `auth_wall`: strong evidence says the intended working page is blocked by authentication.
- `session.logged_in`: remains a heuristic based on existing authentication-cookie/avatar evidence, vetoed by a confirmed wall. It is not an authoritative server-side session check.

A password field alone is not an authentication wall.

### Visibility contract for password fields

A candidate password input counts as visually present only if:

- it is connected and has a non-zero box;
- its own computed style is not `display:none`, `visibility:hidden`, zero opacity, or hidden by `content-visibility`;
- no ancestor suppresses its rendering with `display:none`, hidden visibility, zero opacity, `hidden`, or equivalent content-visibility state;
- its bounding rectangle intersects the current viewport.

Do not use `disabled`, `aria-disabled`, `readonly`, or JavaScript-maintained enabled flags as the visibility test. Those are interaction semantics, not visual visibility. They may be recorded as evidence, but they do not decide whether the surface is a login form.

This specifically fixes the observed DSM case: the `enc_passwd` controls had non-zero dimensions, but their own computed visibility was `hidden` and their rectangles were far outside the viewport. The old probe checked rectangle size and ancestor visibility, but missed the input's own `visibility` and viewport intersection.

### Login-surface classification

When one or more visible password fields exist, inspect only the associated form/role-form context. Classify it as a login surface only when there is corroborating login intent:

- the form action targets a login/authentication route; or
- a submit/action control in the same form has explicit login/reauthentication semantics; or
- the same form contains an identity field (username/account/email/phone) and a submit control.

Otherwise report `auth_surface.kind = unknown` (credential surface seen, login intent not established). Do not search unrelated page-wide buttons or navigation labels to manufacture a match.

### Hard authentication-wall evidence

The following remain sufficient:

- authentication host or login route;
- explicit session-expired / login-expired message;
- a corroborated login surface as defined above.

A password input by itself, even if visible and enabled, is not sufficient. A password input that is disabled by HTML or by JavaScript is not by itself proof of either login or non-login; its form context decides classification.

The public auth-state response returns `auth_surface` separately from `auth_wall`. Ambiguous surfaces do not silently turn into either a confirmed wall or a proof of successful authentication; `logged_in` keeps its existing explicitly heuristic meaning.

## 5. Acceptance matrix

### Hit test

| Fixture | Required result |
|---|---|
| Ordinary target at center | `reachable` |
| Fully covered target | `occluded`, actual blocker identified, zero mouse events |
| Shadow DOM target | Existing composed-tree behavior preserved |
| Missing target | `target_missing` |
| No hit result / probe failure | `unknown`, fail closed |
| Overlay appears after `mouseMoved` | post-move blocker returned, no mouse press |
| Page/business handler does nothing | Not misreported as a successful business operation; existing effect verification applies |

### Authentication

| Fixture | Required result |
|---|---|
| Password field alone, no login context | surface `unknown`; no auth wall |
| Visible password form with login intent | surface `login`; auth wall |
| Identity + password + submit in same form | surface `login`; auth wall |
| Password field itself `visibility:hidden` | not a visible auth surface |
| Password field outside viewport | not a visible auth surface |
| Visible but natively/JS disabled password field | still evaluated by form context, not disabled flag |
| Explicit login route / expiry text | hard auth wall |
| DSM encryption settings | no auth wall; logged-in cookie heuristic preserved |

## 6. Explicit exclusions and change control

No site-specific DSM selectors, field IDs, classes, or special cases. No automatic overlay dismissal, waiting, retries, alternative-coordinate search, or business-action automation. No multipoint sampling or rendering-layer subsystem in this change.

If an acceptance test or live browser observation proves one of these assumptions wrong, record the exact evidence in the findings log and update this document before changing implementation scope. Otherwise this contract is frozen for the implementation.

## 7. Implementation and acceptance record (2026-12-14)

### Landed implementation

- Structured hit evidence is produced by the existing browser-native `elementFromPoint` + open-ShadowRoot descent. No second hit-test engine or CSS stacking reconstruction was introduced.
- The pointer action gate requires `status === reachable` before it dispatches input. It repeats the same query after `mouseMoved`; a blocker appearing during hover prevents `mousePressed` and `mouseReleased`.
- Public blocked/partial click receipts carry the bounded `hit_test` result. Existing `effect_state` and post-action verification semantics remain unchanged.
- Preload now emits `auth_surface` separately from `auth_wall`. Password visibility includes the input's own computed style, ancestor rendering suppression, and viewport intersection. Native/ARIA disabled state is not used as a visibility shortcut.
- Login classification uses only evidence local to the password field's form. A visible password field with no login context stays `unknown`; it does not veto the existing logged-in heuristic.

### Automated verification

- Full Vitest: **118 files passed, 2158 tests passed**.
- Isolated Electron E2E: window-open **30/30**, lifecycle **9/9**, API contract **10/10**, trusted mouse/drag/wheel/keyboard interaction **31/31**.
- `node --check` on changed runtime files and `git diff --check`: passed.
- `npm pack --dry-run`: 131 package entries; all changed runtime source files are included. This repository intentionally excludes architecture docs from its npm `files` allowlist; the document is versioned in Git.

### Live Synology DSM verification

- Runtime: AI Browser 3.0.0 source build `007f4549245a4028921d49b769d449766dccebaa4cfe75c3b55ab4b64693ebb3`.
- Shared-folder list: 13 options; all returned verified AX bounds. `docker` was selected at the end.
- While the `docker` edit dialog was open, the page contained `enc_passwd`, `enc_passwd2`, and `keymanager_passphrase`. The first two had positive-sized boxes but were `visibility:hidden` and far outside the viewport; all were disabled/ARIA-disabled. The new context returned `auth_surface=none`, `auth_wall=null`, and retained the existing `auth_cookie` logged-in heuristic.
- A click attempt on the `权限` tab was blocked before input. The public receipt identified the actual hit/blocker as `DIV.ext-el-mask.sds-window-mask`, recorded point `(394,123)`, `status=occluded`, and `effect_state=none`.
- The same overlay temporarily blocked the Cancel button. No bypass was attempted. After the overlay naturally disappeared, a normal Cancel followed by `不要保存` closed the dialog. Final state: no dialogs, 13 folders, `docker` selected, auth heuristic still logged in. No settings were saved and no files were deleted.

### Separate observation — not part of this change

`ui.list_tabs` continued to label the DSM tab `blank-with-text` even though the contemporaneous CDP screenshot clearly showed the Control Panel window, sidebar, shared-folder rows, and selected `docker` row. The screenshot was 1280×694 CSS pixels (PNG source, DPR 2). The frame was predominantly white (about 72% near-white pixels), which appears to confuse the current blank-page heuristic. The DOM/AX tree and real interactions remained available. This is a separate visual-diagnostic issue; no blank-page detector or compositor code was changed in this work.

### Final repository state

- Implementation commit: `e9b5ef5 feat: expose hit blockers and auth surface context`.
- Fast-forward merged to local `main`; not pushed.
