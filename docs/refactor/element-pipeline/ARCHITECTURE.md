# Architecture — Accepted First-phase Design

Status: ER-001 through ER-008 ACCEPTED. ER-008 includes its independently reviewed five-path correction; final checkpoint: evidence/ER-008/ACCEPTANCE-CHECKPOINT-01.md. ER-009 architecture reassessment is ACCEPTED after DeepSeek-V4.1-Flash returned ACCEPT_WITH_REQUIRED_CLARIFICATIONS and the P2 Charter clarification was applied. No standalone Tree Service or Frame Coordinator module is introduced; D-008 is reaffirmed. No commit authorized.
Baseline: 3995847ee681acd6396554c92ac69677ea1fdc21
Primary decision: PageManager remains the sole first-phase orchestrator (DECISIONS.md D-008).

## 1. Design objective

Reduce coupling in the observation path without moving runtime ownership, changing tree/result semantics, or introducing a second orchestration layer. The first code changes are structural only and must be proven equivalent against characterized contracts.

The objective is not to split page_manager.js by line count. PageManager is a main-process runtime coordinator for tabs, views, navigation, CDP lifecycle, IPC, actions and other systems. Observation extraction must respect its shared state dependencies.

## 2. Accepted current architecture

MCP / WebSocket clients
  -> Main process: ws_server / mcp_server
  -> PageManager [SOLE ORCHESTRATOR IN FIRST PHASE]
     -> DOM tree/context request via IPC -> Preload bridge
        -> extractor.cjs: DOM tree
        -> extractor.cjs: page context
        -> watcher/actions (separate concerns)
     -> AX request via CDP -> axExtractor.js
        -> Accessibility.getFullAXTree
        -> AXNode normalization
     -> Child-frame read via Electron WebFrameMain.executeJavaScript
        -> frame_read_source.js (DOM-JS in frame)
     -> shared pure modules: focus, DOM diff, coverage, ref epochs, value contracts
     -> action path (separate; may invoke on-demand handle preparation)

Runtime ownership:
- PageManager, ws_server, mcp_server, axExtractor.js: main process.
- extractor.cjs, bridge.cjs, actions.cjs, watcher.cjs: preload/renderer.
- frame_read_source.js: source string builder; its generated code executes in the target frame's JS context.
- src/shared/*: shared modules. A file under shared is not automatically pure; verify imports and runtime APIs.

A child-frame read executed through frame.executeJavaScript is frame-local DOM JavaScript, not Chromium AX. The AX path can therefore contain a main-frame AX tree with frame-local DOM-JS subtrees.

## 3. Sole-orchestrator decision

### Accepted

PageManager continues to own:
- resolving tabId to view / webContents;
- IPC request correlation and deadlines for preload operations;
- CDP debugger lifecycle and gateway access;
- deciding whether DOM, AX, or frame-local reads are requested;
- current frame enumeration and scheduling;
- current public/internal entry points getTree() and getTreeViaAx();
- existing ref tracker / per-tab cache ownership and cleanup.

### Deferred

Do not introduce in the first phase:
- a new Tree Service;
- a dedicated cross-process Frame Coordinator;
- an Action Service / Action Engine redesign;
- a cross-source identity or automatic semantic fusion layer.

This is a sequencing decision, not cancellation of the desired stable caller API or logical frame-coordination responsibility in CHARTER.md §5. ER-009 was independently reviewed and accepted with clarification; see evidence/ER-009/INDEPENDENT-REVIEW-01.md. Charter §5 now distinguishes one stable public facade from mandatory standalone service classes, and one logical frame-read responsibility from mandatory standalone coordinator modules.

A Tree Service may be introduced only if multiple higher-layer consumers demonstrably duplicate tree acquisition/normalization/source selection/fusion or depend on collector internals, and a dependency graph proves the service will not become a second PageManager. A Frame Coordinator module may be reconsidered only if a second frame-read scheduler or drifting budgets/ledgers/retries appears, or if a pure planning boundary can be extracted without moving Electron runtime ownership. Action/ref frame ownership lookup may enumerate frames separately but must use the same shared frame identity rules.

## 4. Responsibility boundaries

| Responsibility | Current owner/runtime | First-phase disposition | Boundary rule |
|---|---|---|---|
| DOM tree acquisition and DOM heuristics | extractor.cjs, preload | Keep in preload | Do not move document/layout reads into main for cosmetic symmetry |
| DOM context extraction | extractPageContext() in extractor.cjs, preload | Keep in preload initially; characterize contract first | Context is not the same data as the tree; preserve selector/field semantics |
| IPC request/response and tab correlation | PageManager + bridge.cjs | Keep | Preserve request id, timeout and failure distinctions |
| AX CDP I/O | axExtractor.js, main | Keep main; later isolate the command gateway | CDP debugger objects must not leak into pure shared modules |
| AXNode normalization | axExtractor.js, main pure function | Keep AX-specific; later remove module-level scratch state | Raw AXNode schema stays AX-specific |
| AX modal summary | modalsFromAx, main | Keep AX-specific | Do not pretend it has DOM modal fields/errors |
| Frame source construction | frame_read_source.js, shared | Keep pure source builder | Its output runs in the owning frame; provenance must remain dom-js |
| Frame tree-read scheduling | PageManager._readOopifFrames(), main | Keep as the single DOM/AX read scheduler | Shared budget/ledger/sequence; opaque does not prove OOPIF. Action/ref ownership lookup has separate enumeration loops but shares frame identity rules |
| Normalized frame-tree merge | currently in axExtractor.js | Candidate for pure shared frame helper | Operates on normalized TreeNode + frame DTO, no CDP access |
| Interactive pruning | currently in axExtractor.js | Split neutral pruning from AX-specific text-role restoration | Do not move the current mixed function wholesale |
| Raw AX snapshot | liteSnapshot in axExtractor.js | Keep AX-specific | It consumes raw AXNode fields and currently has test-only callers |
| Map diff | diffLite in axExtractor.js | Candidate for pure shared utility | Keep input/output contract exactly; production builds input via _liteFromTree |
| DOM focus/focused-only | tree_focus.cjs + PageManager | Keep DOM path semantics | AX focused_only is currently ignored; do not claim parity |
| DOM ui.peek diff | tree_diff.cjs | Keep separate | It performs ID remapping and uses bounds/labels/actions; it is not the raw-AX Map diff |
| Ref epoch | ref_epoch.js, PageManager | Keep current ownership | DOM getTree advances tracker; AX reads currently do not |
| Action handle preparation | PageManager + axExtractor.ensureHandles | Separate measured performance task | Do not mix into structural extraction |
| Tab/window/navigation/network/canvas/dialog lifecycle | PageManager and related main services | Out of scope | Preserve existing lifecycle and cleanup |

## 5. First implementation sequence

### ER-003 — Contract characterization / test gaps

Before moving code, add focused tests that characterize current behavior at the pure-helper and PageManager integration boundaries required by ER-004. The task must distinguish:
- direct helper behavior;
- PageManager integration/call-site behavior;
- true Electron/browser behavior that cannot be proven by a pure unit test.

The characterization task must not silently change product semantics. Any test that encodes desired behavior different from current behavior must be labelled as a pending behavioral contract and must not be made green by changing production code inside ER-003.

### ER-004 — Pure frame merge and Map diff extraction

Target seam:
- normalized-tree frame gate merge;
- source-neutral Map key-set diff.

Destination: one pure ESM module, src/shared/tree_observation_ops.js, exporting mergeFrameTrees and diffLite. These are both tree-observation transformations; keeping them together avoids a tiny one-function Map-diff module while preserving named-function separation. The module has no Electron/PageManager/preload/AX/CDP dependency.

Required compatibility:
- axExtractor.js continues to export compatibility aliases for existing imports while production PageManager calls the shared pure modules directly.
- mergeFrameTrees preserves frame order, gate IDs, gate role/label/states/actions/bounds/src, child-lifting rules, single-root wrapping, and empty-frame behavior.
- diffLite preserves revealed/hidden semantics, iteration order, and Map behavior.
- liteSnapshot stays in axExtractor.js.
- filterInteractive stays in axExtractor.js until ER-005.

### ER-005 — Split interactive pruning policy

Separate:
1. source-neutral TreeNode pruning (actions/editor/url and descendants);
2. AX-specific row-label recovery that recognizes StaticText, InlineTextBox, ROW_ROLES, and firstTextOf.

Preserve AX output exactly. Verify that the DOM path no longer imports the AX adapter merely to perform generic pruning. Do not change DOM semantics based on AX text roles.

### ER-006 — AX normalizer invocation-local state

Replace module-level scratch variables (nodeStore, seenNodes, editables, readValue) with a per-invocation context passed to synchronous normalization helpers. Source inspection identifies synchronous re-entrancy through idFor/readValue callbacks as the concrete risk; this is not an asynchronous race. modalsFromAx must also own its local nodeStore because it currently shares the normalizer's module-level Map. Preserve exact normalized tree output.

### Later behavior / performance tasks

- Frame read timeout, empty-vs-failed status and partial coverage: separate behavioral contract, with PageManager integration and real frame tests.
- DOM/AX context and modal parity: separate contract/behavior decision; preserve current shapes until explicitly changed.
- _ensureAxHandles repeated AX acquisition: separate performance measurement and optimization; record CDP command counts and action-path impact.
- Real browser E2E: mandatory for OOPIF ownership, duplicate frame merge, focus, custom controls and trusted actions.

## 6. Dependency direction

Allowed first-phase direction:

PageManager (sole orchestrator)
  -> preload IPC adapter -> DOM tree/context collectors
  -> CDP adapter -> AX reader -> AX-specific normalizer
  -> Electron frame API -> frame-local DOM-JS
  -> pure shared functions (normalized frame merge, Map diff, neutral prune,
                              focus, coverage, ref diagnostics)

Rules:
- Pure shared modules must not import Electron, PageManager, preload code, or a CDP debugger.
- Preload must not import main-process modules.
- The AX adapter may import shared pure helpers, but shared helpers must not import the AX adapter.
- Preserve compatibility exports temporarily; remove only after a repository-wide caller search and tests.
- Do not mix raw AXNode transforms with normalized TreeNode transforms without a documented conversion contract.

## 7. Contract preservation

The following are explicitly not to be normalized or silently changed by structural tasks:
- DOM failure returns fallback tree + read_ok:false/read_error; AX failure returns tree:null + error.
- AX modals shape is narrower than DOM modal shape; the AX context patch list currently does not merge DOM modals.
- focused_only works on DOM and is silently ignored by AX; do not alter this during structural extraction.
- AX mode:diff still performs full acquisition; only payload is reduced.
- AX reads do not advance DOM ref epoch.
- Frame gate IDs (frame-N) and frame element IDs (axf-{frameSeq}-{idx}) are distinct and must not be silently renumbered.
- opaque means preload could not read contentDocument; it is not proof of OOPIF process topology.
- Frame read failures are currently not represented with the same precision as true empty frames; any improvement needs an explicit behavior test and additive contract decision.

## 8. Acceptance gates for every extraction

1. Exact baseline HEAD and dedicated worktree match STATE.json.
2. Task-specific tests pass; known baseline failures remain separately classified.
3. Old/new differential output is identical for structural tasks.
4. No import from shared pure code back into AX/PageManager/Electron/preload.
5. No regression in frame IDs, order, gate routing, refs, or per-tab cleanup.
6. git diff --check, complete diff and changed-file allowlist are clean.
7. Independent read-only review accepts the diff.
8. Controller updates STATE and accepts the task; agents cannot self-accept.
