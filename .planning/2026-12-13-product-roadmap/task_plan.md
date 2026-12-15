# Docker Web Desktop — Task Plan

## Frozen scope

Run the existing AI Browser Electron app in one Docker container and expose the same full desktop through one LAN HTTPS address.

## Tasks

- [x] Freeze product scope to Docker + Web desktop only.
- [x] Add failing Docker deployment-contract tests.
- [x] Add a single-init Docker image with GPU acceleration disabled.
- [x] Replace noVNC with pinned KasmVNC 1.5.2.
- [x] Default-enable KasmVNC IME and configure fullscreen Keyboard Lock path.
- [x] Add local CA + NAS-IP SAN HTTPS and secure-context onboarding.
- [x] Preserve Docker bridge isolation and publish only Viewer port.
- [x] Verify generated certificate chain and IP SAN locally.
- [x] Build image and run container on Mac Colima Linux ARM64 Docker.
- [x] Verify real Chromium Viewer secure context, ordinary RFB keyboard input and Chinese IME composition handler.
- [x] Verify bidirectional clipboard: Mac Command+V to remote textarea and remote Ctrl+C back to macOS clipboard.
- [x] Verify existing persistent data volume is reused and only Viewer port is published.
- [x] Automatically activate Electron X11 main window at container startup so first remote keypress targets AI Browser.
- [ ] Native macOS Pinyin candidate UI / physical hardware keyboard, full OS-reserved shortcut matrix, Windows client and long-duration soak test.
- [ ] Native desktop and broader relevant regression tests.

## Explicit exclusions

Per-Agent containers, Control Plane, Supervisor, remote MCP, auth platform, file-transfer product, custom WebRTC, camera/microphone forwarding, Canvas, games and browser-core refactors.
