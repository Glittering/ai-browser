# ER-013 P1 — Four frozen test failures resolved

Date: 2026-12-12

## Scope

Trae (DeepSeek-V4.1-Flash) modified exactly:
- `README-CN.md`
- `package.json`
- `scripts/render_icon.cjs`
- `tests/test_icon_geometry.js`

Preflight file identities were verified before the round. No tests/commands/builds were run by Trae; controller performed all validation.

## Changes

- README-CN now explicitly says: “安装不算完，必须在目标客户端注册下面这段 MCP server 配置，然后新开一个会话”. DOC-MCP-3's regex contract is satisfied without weakening its test.
- `package.json` adds `pretest: npm run icons -- --png-only`.
- `scripts/render_icon.cjs` accepts `--png-only`; it uses the same Electron-rendered SVG->PNG route, writes only `build/icon.png` and `build/icon@2x.png`, and exits before iconset / ICNS / Dock generation. Full mode remains unchanged.
- `tests/test_icon_geometry.js` adds ICON-06 requiring the exact pretest lifecycle script.

## Verification

1. `node --check scripts/render_icon.cjs`: PASS.
2. `node --check tests/test_icon_geometry.js`: PASS.
3. Package JSON parse + exact pretest check: PASS.
4. `git diff --check`: PASS.
5. PNG-only isolation test:
   - Started with ignored generated `build/icon.png` and `build/icon@2x.png` removed.
   - `npm run icons -- --png-only` regenerated both at 1024×1024, 26,401 bytes each.
   - SHA-256 before and after identical for `build/icon.svg`, `build/icon.icns`, `build/icon-dock.png`, `build/icon.ico`, and every member in `build/icon.iconset`.
   - PASS: no release icon/iconset output was modified.
6. Focused tests `npx vitest run tests/test_bug3_agent_docs.js tests/test_icon_geometry.js --reporter=dot`: **24/24 PASS** (DOC-MCP-3 file 15/15, icon geometry/lifecycle 9/9).
7. Full `npm test -- --reporter=dot`:
   - `pretest` automatically invoked PNG-only renderer and reported skip of iconset / ICNS / Dock.
   - **115/115 test files PASS; 2044/2044 tests PASS; exit code 0.**
   - This resolves all four prior frozen failures: DOC-MCP-3, ICON-04, ICON-05b, ICON-05c.

## Result

**P1 ACCEPTED.** The four historical full-suite failures are no longer present. P2–P6 remain active work and have not been dispositioned.

## Trae output hashes

- `package.json`: `acaa63cca7d2d23e9585cc0231589417e8c058344ad76bed51bae048886077e0`
- `README-CN.md`: `56676e50a4efa1febe2cfba11a90e07d89ffe44e296197b31668d20a5c1d52d4`
- `scripts/render_icon.cjs`: `fa919f1b35cfb1e0b2ee65e0e846320b162172133ef421a31cc5e3f199e1e303`
- `tests/test_icon_geometry.js`: `506b3e0ac883065f034607a4addf901762d73ae080879e5b58b503c77fb41b59`

Branch/HEAD remain `refactor/element-pipeline` / `3995847ee681acd6396554c92ac69677ea1fdc21`. No staging or commit.
