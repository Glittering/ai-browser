# Progress

- Scope frozen: one Docker container, one Electron Runtime, one full remote desktop Viewer.
- User identified duplicate Tini init, absent `/dev/dri`, broken CJK IME, shortcuts and clipboard.
- Removed Compose `init: true`; kept image Tini as PID 1.
- Fixed Docker `AI_BROWSER_GPU=off`; KasmVNC DRI3 disabled.
- Replaced noVNC with pinned KasmVNC 1.5.2 and set Viewer IME on by default.
- Switched startup to the YAML-aware `kasmvncserver` wrapper (not direct `Xkasmvnc`), created a private write-capable internal Kasm user to satisfy the wrapper, and added `xauth` for Xauthority setup. This ensures the bidirectional clipboard DLP and `hw3d:false` settings are really applied.
- Added HTTPS/WSS with a persistent local CA and an IP-SAN leaf certificate. `.env` supplies the NAS IP.
- Returned to Docker bridge networking; only Viewer port published.
- Docker desktop contract tests pass 6/6. Shell syntax and `git diff --check` pass. CA chain/SAN tested locally.
- Docker daemon unavailable on the development Mac; no real image build or live viewer test claimed.

- Real Mac Docker verification completed on Apple Silicon/Colima ARM64. KasmVNC image built and container runs healthy on port 6080 with one Tini PID 1 and reused data volume.
- Real Chromium 157 Viewer: secure context and Kasm connection pass; normal RFB keyboard input and Chinese composition handler pass after correcting Electron X11 active-window focus.
- Added version-anchored KasmVNC standalone Viewer patch for seamless clipboard in both directions and fresh clipboard read on every Command/Ctrl+V. Verified Command+V into remote textarea and remote page Ctrl+C to macOS `pbpaste`.
- Native OS IME candidate UI, physical hardware-keyboard acceptance, all reserved shortcuts and non-macOS clients remain unverified.

- Final usability correction: install xdotool and automatically focus the Electron X11 main window after it becomes visible. Rebuilt the final image; startup log reported focused window ID 4194306 and `_NET_ACTIVE_WINDOW` resolved to AI Browser with no manual focus command. Final container is running healthy, restart count 0.

- Chromium OS sandbox probe: `AI_BROWSER_SANDBOX=1` cannot start under this Colima VM because namespace creation returns `Operation not permitted`; current non-root Docker launch therefore remains explicit `--no-sandbox`.
