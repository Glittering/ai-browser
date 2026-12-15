# Trae P2 implementation — preload and AX public-path fault injection

**Model: DeepSeek-V4.1-Flash only.** Continue in the isolated Trae Agent window for ai-browser-element-pipeline; current model is confirmed in UI as DeepSeek-V4.1-Flash. Do not switch models.

## Role boundary

Code writer + self-review only. Do not execute shell commands, tests, E2E, Electron, npm, build or git. Controller will run all verification.

## Workspace guards

- Workspace: /Users/Zhuanz/Documents/trae_projects/ai-browser-element-pipeline
- Branch refactor/element-pipeline; HEAD 3995847ee681acd6396554c92ac69677ea1fdc21.
- Do not touch the original ai-browser worktree.
- No staging, commit, reset, clean, stash or branch operations.

## Exact allowlist

You may modify/create only:
1. CREATE src/shared/test_faults.cjs
2. MODIFY src/preload/bridge.cjs
3. MODIFY src/main/page_manager.js
4. CREATE e2e/er013_fault_injection.cjs

No other file is authorized. In particular, do not touch tests, package scripts, documentation, build assets, campaign files or existing E2E harness files.

## Preflight hashes

Verify current identities before any edit; stop if any differs:
- src/preload/bridge.cjs: 6386b35cd0b22aa35aa4c503cadfec2fbd9871d8c640904283f7d2a687299eec
- src/main/page_manager.js: 8b4d4708bdba5fc35fc5d9c2aa3d2c1900db6764d8a37ec90ffbaeb25a882fe1
- e2e/_harness.cjs (reference only, DO NOT MODIFY): 2d9ff1da23cce35706162cab867eb891d3da0d0ce3e6a3b1520b3822ae5707cb
- e2e/_window_mode.cjs (reference only, DO NOT MODIFY): 5dce05d7361f8f687e4251f2f2005a604684d3a9b35a1dc1b815255cf3781edb
- e2e/_spawn_guard.cjs (reference only, DO NOT MODIFY): 7684a5bdb5c57b9c869ab0098bef79a04bb99b6d0c25c4d473bbcde44a3b9eea

## A. Shared test-fault gate

Create src/shared/test_faults.cjs with a small, closed allowlist of test-fault names. It must export a predicate such as isTestFaultEnabled(name) with these mandatory gates:
- process.env.NODE_ENV === 'test'
- process.env.AI_BROWSER_ENABLE_TEST_FAULTS === '1'
- name is one of the two exact allowlisted variables below and its value is exactly '1'.

Exact allowed names:
- AI_BROWSER_TEST_FAIL_DOM_CONTEXT
- AI_BROWSER_TEST_FAIL_AX_FRAME_ENUMERATION

Unknown variable names must return false. No wildcard/generic error injection. Keep the module side-effect free.

## B. Preload DOM-context injection (real isolated preload path)

In src/preload/bridge.cjs:
- Import the helper.
- Only in the ipcRenderer.on("ai:extract") handler, wrap the DOM context collector callback so that AI_BROWSER_TEST_FAIL_DOM_CONTEXT=1 throws a deterministic private test error immediately before extractPageContext().
- Do not inject into ai:context; AX reads use that separate context-only channel to supplement an already-acquired AX tree and it must remain healthy in the dual-fault E2E.
- Keep the call order unchanged: extractTree must complete first, then the DOM-context collector fails, then the existing collectOutcome / IPC DTO logic reports tree=complete and dom_context=failed / bridge_read_error.
- Do not expose the injected error string anywhere in the public payload; the current bridge contract already sanitizes it.

This is intentionally a main-process env-configured, isolated-preload test seam. It proves that the real preload bridge's collector-failure contract is integrated through real Electron and the public API; do not claim this simulates a renderer-originated DOM failure.

## C. AX frame-enumeration injection (real _finishAxTree path)

In src/main/page_manager.js:
- Import the helper.
- In _readOopifFrames(view, tabId), inside the existing enumeration try block and before reading view.webContents.mainFrame.framesInSubtree, throw a fixed private test error only when AI_BROWSER_TEST_FAIL_AX_FRAME_ENUMERATION=1 is enabled by the shared gate.
- The existing catch/typed-result path must normalize this to exactly {frames:[], ledger:[], enumeration_status:'enumeration_failed', frames_enumerated:null} and register unknown frame coverage as today.
- Do not bypass getTreeViaAx, _finishAxTree, or aggregateFrameStage; the E2E must exercise the genuine public route.

## D. Real Electron public-API E2E

Create e2e/er013_fault_injection.cjs. It must:
- Use the existing e2e/_harness.cjs, e2e/_window_mode.cjs, and e2e/_spawn_guard.cjs unchanged.
- Start its own loopback HTTP fixture server with an HTML page containing a unique title, heading and visible input.
- Launch a real Electron app from the project root with an isolated userData path, hidden window mode, unique configurable AI_BROWSER_PORT, and env:
  NODE_ENV=test,
  AI_BROWSER_ENABLE_TEST_FAULTS=1,
  AI_BROWSER_TEST_FAIL_DOM_CONTEXT=1,
  AI_BROWSER_TEST_FAIL_AX_FRAME_ENUMERATION=1.
  Delete inherited ELECTRON_RUN_AS_NODE.
- Track the child via guard.track(child); wait for port; connect tools/browser.cjs Browser; call ui.server_info and harness.assertIdentity before testing.
- Use only public Browser RPC calls for the assertions (ui.new_tab, ui.get_tree, ui.close_tab). Do not inspect PageManager, preload internals or CDP from the test runner.
- Assert the default DOM ui.get_tree result:
  - non-empty real tree with fixture heading (not fallback tree);
  - context.sources.tree.status === 'complete';
  - context.sources.dom_context.status === 'failed';
  - context.sources.dom_context.reason_code === 'bridge_read_error';
  - if legacy DOM projection is present, read_ok === false and read_error === 'context-read-failed';
  - serialized public result does not contain the injected error string.
- Assert AX ui.get_tree({tab, ax:true}) result:
  - real non-empty AX tree preserved;
  - context.sources.tree.source === 'ax' and status complete;
  - context.sources.ax_context.status === 'complete';
  - context.sources.dom_context.status === 'complete' because ai:context was intentionally not injected;
  - context.frame_hints.enumeration_status === 'enumeration_failed';
  - context.frame_hints.read_status === 'failed';
  - frames_enumerated === null, and frames_read === 0.
- Print one PASS/FAIL line per assertion and a final summary; nonzero exit on any failure.
- Use try/finally cleanup: close Browser socket, close fixture server, and kill only the owned Electron process group (or the existing spawn guard's cleanup). Preserve the isolated userData directory and report its exact path; do not delete it.
- Set a bounded global timeout and fail closed if the server identity does not match the child PID.
- Add clear run instructions in the file header, e.g. AI_BROWSER_PORT=9261 node e2e/er013_fault_injection.cjs.

## Self-review

Inspect only your own diff and verify:
- Exactly these four paths changed/created.
- Test fault gate has exact two-variable allowlist and requires both test gates.
- DOM fault exists only in ai:extract (not ai:context), after extractTree has succeeded.
- AX fault exists inside _readOopifFrames' enumeration try block.
- E2E calls public APIs only and validates both paths.
- Cleanup never kills unrelated Electron processes or deletes userData.
- You executed no commands or tests.

Return a concise report with four file descriptions and SHA-256 hashes. Do not claim runtime tests passed.
