# Trae P1 implementation — exact four-file allowlist

**Model requirement: DeepSeek-V4.1-Flash only.** Use the already-open isolated Trae Agent workspace for `ai-browser-element-pipeline`; its saved recent model selection is `solo_agent_1__deepseek-v4.1-flash`. Do not switch models or use a different model.

## Role boundary

You are the code writer and code reviewer only. Do not run shell commands, tests, build commands, Electron, npm, git, or scripts. The controller will run every verification independently.

## Workspace and source identity preflight

Workspace: `/Users/Zhuanz/Documents/trae_projects/ai-browser-element-pipeline`
Branch should remain `refactor/element-pipeline`; HEAD should remain `3995847ee681acd6396554c92ac69677ea1fdc21`.

Before editing, inspect the current contents and verify these exact SHA-256 identities. If any mismatch, stop and report; do not attempt to reconcile or edit:
- `package.json` — `8330141894fbf183f89a16c81e2c4c854be87bf0b301da229d41e623d823ab58`
- `README-CN.md` — `c6c940f0a2750fbfbe41aed320667e382baf32e878b9fa5a9fbeb065d2575c3b`
- `scripts/render_icon.cjs` — `f57b50c78144961efbfa21d7a6c669437e57cbbeca12554dd6b5bba8b0ba656f`
- `tests/test_icon_geometry.js` — `91cb70d4ad6b238023e6cbede8b2fad28c61d937e72a82112f8c6e53815a9991`

## Exact authorized files

You may edit only these four paths:
1. `README-CN.md`
2. `package.json`
3. `scripts/render_icon.cjs`
4. `tests/test_icon_geometry.js`

No other file, including lockfiles, build outputs, source modules, docs, or tests, is authorized in this round.

## Required changes

### A. README-CN.md — DOC-MCP-3

The current introductory MCP callout says the App/Skill does not automatically register MCP tools, and says to add the server config. The test requires a clear mandatory registration statement matching `/都不算完|必须.*注册/`, plus a new session instruction and the existing client list. Make the wording explicit and idiomatic, e.g. say **必须在目标客户端注册 MCP server 配置** and then start a new session. Preserve the accurate distinction between installing the server package and registering the server in the Agent client. Do not weaken or change the test's semantic requirement.

### B. scripts/render_icon.cjs — safe PNG-only mode

The renderer currently generates ignored `build/icon.png` and `build/icon@2x.png`, then regenerates tracked `build/icon.icns` and `build/icon-dock.png`. The normal full `npm run icons` behavior must remain unchanged.

Add an explicit `--png-only` mode:
- Parse the flag as a boolean near other script constants.
- Render from the existing tracked `build/icon.svg` using the same Electron path as today.
- Write only the generated PNG outputs required by tests: `build/icon.png` and `build/icon@2x.png`.
- Exit successfully immediately after the PNG outputs are complete.
- Do **not** delete, create, or rewrite the iconset, tracked `build/icon.icns`, tracked `build/icon-dock.png`, or any other path in this mode.
- Normal mode without the flag must retain its existing full generation behavior.

Add clear console output identifying PNG-only mode.

### C. package.json — test lifecycle prerequisite

Add npm's `pretest` lifecycle script with exact command:
`npm run icons -- --png-only`

Do not change the existing `test` script. Do not change unrelated scripts or package metadata. No package-lock change is needed for a scripts-only change.

### D. tests/test_icon_geometry.js — guard the lifecycle contract

Add one focused assertion that reads package.json and ensures `scripts.pretest` equals `npm run icons -- --png-only`. Keep the actual icon geometry tests intact. The purpose is to prevent the suite from silently losing its generated-icon prerequisite again.

## Design constraints

- Do not weaken ICON-04/05/05b/05c geometry assertions.
- Do not commit or generate outputs.
- Do not modify the tracked ICNS/Dock assets.
- Keep implementation minimal and root-cause oriented.
- Do not stage or commit anything.

## Self-review required

After editing, inspect your own diff and confirm:
- Exactly the four allowlisted paths changed.
- PNG-only returns before the ICNS and Dock generation sections.
- Full mode behavior remains as before.
- The npm pretest lifecycle runs the PNG-only generator.
- DOC-MCP-3 has an explicit “MCP 必须注册到客户端 + 新开会话” instruction.
- No tests or commands were executed by Trae.

Return a concise implementation report with each changed file, key behavior, any caveats, and SHA-256 of the resulting four files. Do not claim tests passed.
