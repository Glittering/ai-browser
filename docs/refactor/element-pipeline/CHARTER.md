# Project Charter — Element Pipeline Refactor

## 1. Mission

Reshape AI Browser's page-observation implementation into clear, testable modules with one stable observation contract for callers. Reduce redundant reads and cross-layer coupling. Preserve and improve the product's ability to understand real web interfaces, including custom controls, dialogs, shadow DOM, same-origin frames, and OOPIFs.

The objective is **lower total system complexity**, not merely smaller files or more modules.

## 2. Product principles

1. DOM and Chromium AX are complementary evidence sources. Neither is to be removed simply to make the architecture uniform.
2. A caller-facing tree contract should be consistent. Internal collectors may retain source-specific facts and provenance.
3. Visual/screenshot inspection is an on-demand observation source for cases DOM/AX cannot represent, not an always-on third full scan.
4. Browser actions are a separate concern from observation. Do not change click/type/paste/upload semantics during a pure observation-module extraction.
5. Evidence must remain truthful: inferred facts must not be represented as native browser facts; source and confidence/provenance must remain available where relevant.
6. Main/preload process boundaries are real architectural constraints. Do not move code across them for cosmetic symmetry.
7. Frame identity and operation routing must remain correct. A ref must never silently resolve to a different element or frame.
8. Failure, partial coverage, unknown, and empty page are distinct outcomes. A failed read must not be normalized into a plausible empty tree.

## 3. In-scope

Primary scope:
- DOM collection and DOM-derived context extraction.
- AX collection and AX normalization.
- Shared tree normalization/filtering/identity helpers.
- Same-origin iframe and OOPIF observation coordination.
- Tree orchestration currently owned by PageManager.
- Avoidable duplicate work on observation/handle preparation, but only as a separately measured task after structural boundaries are established.
- Architecture tests and contract/differential tests needed to enforce the new boundaries.

## 4. Explicitly out of scope for the initial refactor

Do not redesign or broadly split:
- tab and group lifecycle;
- navigation state machine;
- window layout and window lifecycle;
- download and network monitoring;
- Canvas hook behavior;
- WebSocket/MCP public protocol;
- action implementation (click, type, paste, upload, drag, wheel), except a later separately authorized task for observation-handle preparation;
- anti-bot behavior, stealth, or browser identity.

These systems may be dependencies of the observation pipeline, but must not be pulled into this refactor without an approved scope-change decision.

## 5. Required end state

- One stable, public tree-reading facade for higher layers (currently ui.get_tree), with a consistent outer {tree, context} contract on successful reads. Callers learn actual source and completeness from context.sources; they must not import collector internals or infer provenance from tree shape. The facade may accept a documented acquisition preference (for example ax:true), but that preference does not make DOM and AX evidence interchangeable. Source-specific failure and modal semantics remain explicit.
- Separate DOM and AX collector responsibilities and test seams.
- A well-defined Context collection path with consistent semantics across observation modes.
- One logical Frame Coordination responsibility: a single main-process read scheduler for child-frame tree reads, with shared identity/sequence rules, per-frame outcomes, budget and ledger for DOM and AX paths. Action/ref ownership resolution may enumerate frames separately as needed, but must use the same shared identity rules. The scheduler may remain a cohesive PageManager method while it requires Electron WebFrameMain/CDP/IPC runtime ownership; a standalone module is justified only when it measurably reduces coupling without creating a second orchestrator.
- Shared, Electron-free tree normalization/filtering utilities where practical.
- A documented fusion policy: when to merge, deduplicate, retain distinct nodes, report conflicts, or preserve source-specific evidence.
- PageManager remains the first-phase sole orchestrator and stable facade. It owns tab/view/WebContents/CDP/IPC lifecycle and public result assembly, composes source-specific collectors and shared pure helpers, and may retain source-specific integration glue. Generic source-neutral transformations should live in shared helpers where practical; a second orchestration layer must not take over runtime ownership.
- Architecture boundary tests prevent dependencies from reversing or being silently reintroduced.
- No regression in established behavior; improved coverage and fewer redundant observations are demonstrated with evidence.

## 6. Non-negotiable safety rules

- Never run destructive Git operations: no reset, clean, checkout-overwrite, stash, forced branch movement, or broad deletion.
- Never modify the original main worktree or the historical detached baseline worktree.
- Work only in the dedicated refactor worktree unless the controller explicitly changes the instruction.
- Never modify source or test behavior during ER-001. It is read-only.
- Never change tests merely to make them pass. Test changes require a task card and an explanation.
- Do not commit unreviewed work. The implementing agent does not create acceptance commits.
- Do not claim tests passed without final process exit status and recorded output.
- If the worktree, branch, baseline SHA, existing user data, or task scope differs from STATE.json, stop.

## 7. Quality attributes and proof

The project is accepted only on evidence for:
- behavioral correctness;
- module boundary correctness;
- ref/frame identity correctness;
- failure and partial-read truthfulness;
- no duplicate or unnecessary expensive reads on critical paths;
- maintainability and comprehensibility;
- testability without requiring a full Electron runtime wherever pure modules are possible.

No numeric performance target may be invented before a reproducible baseline is captured.
