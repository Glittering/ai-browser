# Canvas Agent Pipeline

Status: foundational capabilities established; broad graphical-scene understanding remains deferred. This contract does not claim universal scene understanding. See PLAN_GRAPHICAL_SURFACE_RUNTIME.md for the proposed, non-authorized long-term direction.

## Scope

AI Browser should understand and operate Canvas-backed **application interfaces** such as whiteboards, diagram editors, design tools, charts, map editors, and other user-authorized interactive applications.

Third-party anti-bot challenges (CAPTCHA, hCaptcha, reCAPTCHA, Turnstile, Arkose, and equivalent verification surfaces) are explicitly outside the automation target. Their presence must not be treated as a request to infer or submit challenge answers.

## First-principles model

A Canvas is a rendering surface, not a semantic document. The pipeline must keep five different questions separate:

1. **What is on the page?** Discover DOM/AX controls, canvas surfaces, frames, and the owning application.
2. **What does the canvas contain?** Prefer the application's own object model. Draw-call logs are evidence about rendering, not a complete scene graph.
3. **Where is an object?** Convert from application/world coordinates through the library viewport transform, Canvas backing store, CSS content quad, and finally viewport CSS.
4. **How is it operated?** Use the application's normal interaction path and real browser input. Do not write arbitrary DOM state to simulate an edit.
5. **Did it work?** Read the application's model again or obtain an independently attributable visual change. A dispatched mouse event is not proof.

## Coordinate spaces

These spaces are not interchangeable:

| Space | Meaning | Used by |
|---|---|---|
| Application/world | Diagram/document coordinates, including app zoom and pan | Library-specific model adapter |
| Canvas backing pixels | `HTMLCanvasElement.width/height` coordinates | Canvas rendering surface |
| Capture image pixels | Actual PNG pixels returned by capture | Visual inspection |
| Viewport CSS pixels | Browser viewport coordinates | `ui.act` click/drag |
| Screen/device pixels | OS-level pixels, if a native desktop tool is used | Desktop automation only |

The Canvas capture response now exposes:

- `rect_css`: canvas bounding rectangle in viewport CSS pixels.
- `backing_store_px`: intrinsic canvas dimensions.
- `image_pixels`: dimensions read from the returned PNG header, not guessed from CSS size.
- `device_pixel_ratio`.
- `geometry.canvas_backing_to_viewport_css.matrix`.
- `geometry.screenshot_image_to_viewport_css.matrix`.

Matrices use `x' = a*x + c*y + e` and `y' = b*x + d*y + f`. The first maps backing-store points; the second maps pixels in the captured PNG. The matrices are not a substitute for an app's own world/zoom/pan transform.

If geometry is missing, perspective-distorted, or marked approximate, the Agent must not silently invent a point. It should use an application adapter, reacquire the viewport, or report the surface as not safely mappable.

Current `canvas_capture` scope is the current top-level document. It does not recursively capture child frames or cross-process OOPIF documents.

## Current layers

| Layer | Existing capability | Honest limitation |
|---|---|---|
| DOM/AX | Read semantic controls and iframe trees | Canvas-drawn objects are not DOM nodes |
| App model | Fabric, Konva, Paper.js, and Excalidraw expose object/element data plus viewport CSS mapping when their native model and transform APIs are available | Fabric/Konva require object geometry and viewport transforms; Paper.js requires `view.projectToView`, `view.viewSize`, and the canvas DOM rect; Excalidraw requires `getAppState()` zoom/scroll/offset. None proves the app's true hit region. Current Electron fixtures use API-compatible test doubles, not bundled third-party library builds |
| Draw trace | 2D text, shape/image/path bounds, bounded call history | Draw bounds are not hit regions; a renderer may clear and repaint without meaningful object calls |
| Frame fingerprint | Detect canvas changes and attribute stable/idle/repeating repaint behavior | Detects change, does not explain what object changed |
| Image capture | Capture an individual top-level canvas and expose coordinate metadata | Visual interpretation remains a separate model capability; WebGL stays opaque |

Never interpret an empty `texts[]` as an empty canvas. Full-frame renderers may use paths, atlases, images, or WebGL without calling `fillText`.

## Required operating loop

1. Read the semantic tree and page capabilities.
2. Identify the canvas surface and its application/library model.
3. If a supported app model exists, read the scene and its transforms before using pixels.
4. Capture the canvas only when the structured model is insufficient. Use the returned PNG dimensions and coordinate matrices; do not assume DPR=1.
5. Convert a grounded object point into viewport CSS coordinates. If the model-to-viewport transform is unknown, do not claim coordinate certainty.
6. Act through normal UI input on a supported application surface. For point selection use `browse_act {action:"click", target:<canvas-ref>, click:{at:{x,y}}}`; the point is viewport CSS and must hit-test against the supplied Canvas ref. For movement use `browse_act {action:"drag", drag:{from:{x,y}, to:{x,y}}}`. `click.at` currently supports only main-frame targets; OOPIF targets fail closed.
7. Re-read the model or compare a fresh snapshot/diff. For animated surfaces, distinguish idle, identical repeat, and un-attributable drift.
8. Report the level of evidence: model-confirmed, visual-confirmed, dispatch-only, or unverifiable.

## Acceptance gates

Canvas support is not complete until isolated fixtures cover:

- DPR 1 and 2, and backing-store dimensions different from CSS dimensions.
- CSS scale, rotation, skew, scroll, viewport resize, and transformed ancestors.
- Application zoom/pan and per-library transforms (Fabric viewportTransform, Konva Stage transform, Paper.js View.projectToView, Excalidraw AppState scene/viewport mapping).
- Nested/grouped objects, selection handles, locked/hidden objects, text, and image assets.
- Normal click via `click.at`, drag, resize, rotate, pan, and zoom through trusted browser input; prove the page handler received a trusted event and read back the model.
- Independent read-back of the app model after each operation.
- Stable repaint, identical repeat, and continuously drifting scenes.
- Canvas in same-origin and cross-origin application frames, with frame scope stated explicitly.
- Fail-closed behavior when mapping, model acquisition, or effect attribution is uncertain.

Current verified baseline (2026-12-15):
- `npm test`: 122 files / 2,300 tests PASS.
- `npm run canvas`: 44 PASS / 0 FAIL, including Canvas fingerprint attribution, visual capture geometry, and DOM-independent effect verification.
- `npm run appmodel`: 33 PASS / 0 FAIL, including Fabric/Konva/Paper.js/Excalidraw mappings, trusted Canvas click/drag, fail-closed hit testing, and independent model read-back.
- `npm run modeldiff`: 16 PASS / 0 FAIL, including same-frame child-frame snapshot/diff.
- `npm run interact`: 34 PASS / 0 FAIL, including trusted drag, wheel, keyboard, and target-hit verification.
- `tests/test_app_model.js`: 47 PASS; `tests/test_canvas_geometry.js`: 6 PASS; `tests/test_stroke_geometry.js`: 14 PASS.
- MCP schema budget: 17,184 / 17,200 bytes.
- These are current-source automated fixture results. They do not prove production compatibility with every third-party library or arbitrary game engine.

These are foundations, not a claim that all Canvas applications are supported. Four known libraries now have initial object-to-viewport mapping. API-compatible Electron fixtures prove trusted click/drag plus independent model read-back for all four, but production integration with actual third-party library builds and real sites is still required. Arbitrary Canvas, custom renderers, and WebGL remain app-specific or opaque.
