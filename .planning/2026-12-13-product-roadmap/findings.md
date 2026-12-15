# Findings

- The app already launches Electron through `scripts/start.cjs`; `AI_BROWSER_USER_DATA`, `AI_BROWSER_DOWNLOAD_DIR` and `AI_BROWSER_PORT` are supported environment seams.
- Internal AI Browser WS defaults to `127.0.0.1` because the protocol has no authentication. It remains unpublished.
- noVNC was unsuitable for this use: CJK IME composition is incomplete and browser-native shortcuts/clipboard are limited.
- KasmVNC 1.5.2 includes fixes for Ctrl with foreign-language keyboard layouts, IME support, Chromium Keyboard API support and a built-in web client. Package SHA256 values for amd64 and arm64 were verified directly against downloaded release artifacts.
- KasmVNC IME defaults off in its client; the Viewer URL must pass `enable_ime=true` to enable it by default.
- KasmVNC seamless clipboard uses `navigator.clipboard.read/write`. Ordinary `http://NAS-IP` is not a secure context, so HTTPS is required for full clipboard and Keyboard Lock behavior.
- KasmVNC Keyboard Lock is activated by its Fullscreen control and requires a secure context/user activation; some OS-reserved keys may remain unavailable.
- Docker bridge networking is retained. A single `.env` value `AI_BROWSER_PUBLIC_HOST` feeds the certificate IP SAN, matching the NAS IPv4 the user opens.
- The local CA + server certificate generation script was executed on the Mac with a test IP; chain verification and SAN matching passed.
- The development Mac has no Docker CLI/Engine, so image build/runtime verification remains blocked until a Docker-enabled Linux host is used.

- KasmVNC must be started through its `kasmvncserver` wrapper when relying on `/etc/kasmvnc/kasmvnc.yaml`; direct `Xkasmvnc` launch bypasses the YAML-to-CLI conversion. Startup now creates an internal write-capable Kasm user (not exposed to Viewer auth) and uses the wrapper with `-noxstartup`.

- KasmVNC 1.5.2 standalone Web Viewer updates its local clipboard panel on remote CutText but does not automatically write the host system clipboard. A version-anchored startup patch adds standalone clipboard-down writing and refreshes local clipboard on each Command/Ctrl+V before forwarding paste to the remote X11 session.

- A fresh Openbox desktop can leave `_NET_ACTIVE_WINDOW` unset and route initial RFB keypresses to the window manager. `run-desktop.sh` now waits for the Electron WM_CLASS `glittering0717-ai-browser`, raises/focuses its first visible window using xdotool. Final clean container startup logged the focused X11 window and `_NET_ACTIVE_WINDOW` points to AI Browser.

- Independent Electron smoke test with the SUID helper correctly set root:root 4755 still failed when `AI_BROWSER_SANDBOX=1`: Colima denied PID/user/network namespace creation (`errno=Operation not permitted`). Current Docker profile intentionally uses `--no-sandbox`; do not report the Chromium OS sandbox as active.
