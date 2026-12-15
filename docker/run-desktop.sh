#!/bin/sh
set -eu

export DISPLAY="${DISPLAY:-:1}"
SCREEN_WIDTH="${SCREEN_WIDTH:-1600}"
SCREEN_HEIGHT="${SCREEN_HEIGHT:-1000}"
KASM_PID=
OPENBOX_PID=
APP_PID=
MCP_PID=

cleanup() {
  [ -z "$MCP_PID" ] || kill "$MCP_PID" 2>/dev/null || true
  [ -z "$APP_PID" ] || kill "$APP_PID" 2>/dev/null || true
  [ -z "$OPENBOX_PID" ] || kill "$OPENBOX_PID" 2>/dev/null || true
  [ -z "$KASM_PID" ] || kill "$KASM_PID" 2>/dev/null || true
  [ -z "$MCP_PID" ] || wait "$MCP_PID" 2>/dev/null || true
  [ -z "$APP_PID" ] || wait "$APP_PID" 2>/dev/null || true
  [ -z "$OPENBOX_PID" ] || wait "$OPENBOX_PID" 2>/dev/null || true
  [ -z "$KASM_PID" ] || wait "$KASM_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

/app/docker/generate-certs.sh

# Provision persistent credentials before rendering the authenticated management
# page, which embeds the current MCP token behind KasmVNC Basic Auth.
sh /app/docker/provision-viewer-auth.sh
sh /app/docker/provision-mcp-auth.sh
sh /app/docker/provision-viewer-admin-auth.sh

rm -rf /tmp/kasmvnc-www
mkdir -p /tmp/kasmvnc-www
cp -a /usr/share/kasmvnc/www/. /tmp/kasmvnc-www/
node /app/docker/patch-kasmvnc-viewer.cjs /tmp/kasmvnc-www
node /app/docker/render-viewer-config.cjs /app/docker/index.html /tmp/kasmvnc-www/index.html
cp /data/tls/ca.crt /tmp/kasmvnc-www/ai-browser-ca.crt
chmod 0644 /tmp/kasmvnc-www/index.html /tmp/kasmvnc-www/ai-browser-ca.crt

# Docker restart keeps the container writable layer (including /tmp). If the
# previous X server was terminated before cleaning its lock/socket, remove
# only stale endpoints after proving this display is not currently reachable.
DISPLAY_NUM="${DISPLAY##*:}"
X_LOCK="/tmp/.X${DISPLAY_NUM}-lock"
X_SOCKET="/tmp/.X11-unix/X${DISPLAY_NUM}"
if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
  if [ -e "$X_LOCK" ] || [ -S "$X_SOCKET" ]; then
    echo "[docker] clearing stale X11 endpoints for display $DISPLAY"
    rm -f "$X_LOCK" "$X_SOCKET"
  fi
fi

# The kasmvncserver wrapper is required here: unlike launching Xkasmvnc
# directly, it reads /etc/kasmvnc/kasmvnc.yaml and translates the YAML DLP,
# clipboard and GPU settings into the X server's real command-line options.
kasmvncserver \
  -geometry "${SCREEN_WIDTH}x${SCREEN_HEIGHT}" \
  -interface 0.0.0.0 \
  -websocketPort 6080 \
  -SecurityTypes None \
  -sslOnly 1 \
  -cert /data/tls/server.crt \
  -key /data/tls/server.key \
  -httpd /tmp/kasmvnc-www \
  -FreeKeyMappings \
  -Log '*:stdout:30' \
  -noxstartup \
  :1

# The wrapper daemonizes Xkasmvnc and records its PID beneath ~/.vnc.
for _ in $(seq 1 50); do
  for candidate in "$HOME"/.vnc/*:1.pid; do
    [ -f "$candidate" ] || continue
    KASM_PID="$(cat "$candidate" 2>/dev/null || true)"
    break
  done
  [ -n "$KASM_PID" ] && kill -0 "$KASM_PID" 2>/dev/null && break
  KASM_PID=
  sleep 0.1
done
if [ -z "$KASM_PID" ] || ! kill -0 "$KASM_PID" 2>/dev/null; then
  echo "[docker] KasmVNC did not create a live X server process" >&2
  exit 1
fi

ready=0
for _ in $(seq 1 100); do
  if ! kill -0 "$KASM_PID" 2>/dev/null; then
    echo "[docker] KasmVNC exited before its X display became ready" >&2
    exit 1
  fi
  if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.1
done
if [ "$ready" -ne 1 ]; then
  echo "[docker] KasmVNC display did not become ready on $DISPLAY" >&2
  exit 1
fi

openbox --sm-disable &
OPENBOX_PID=$!
node scripts/start.cjs &
APP_PID=$!

# Electron can appear without being the active X11 window on a fresh Openbox
# session. Make its first visible top-level window the initial keyboard target
# so the first real remote keypress is delivered to AI Browser, not Openbox.
# Users can switch focus to any other window normally after the desktop is live.
electron_window=
for _ in $(seq 1 240); do
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    echo "[docker] AI Browser exited before its main X11 window became visible" >&2
    wait "$APP_PID" || exit $?
    exit 1
  fi
  electron_window="$(xdotool search --onlyvisible --class 'glittering0717-ai-browser' 2>/dev/null | tail -n 1 || true)"
  [ -n "$electron_window" ] && break
  sleep 0.25
done
if [ -n "$electron_window" ]; then
  xdotool windowraise "$electron_window" || true
  xdotool windowfocus --sync "$electron_window" || true
  echo "[docker] focused AI Browser X11 window $electron_window"
else
  echo "[docker] warning: AI Browser window not found for initial X11 focus" >&2
fi

# The HTTP transport reuses the same MCP tool implementation as native stdio
# clients, but it is protected by a per-worker bearer token and HTTPS. The
# protected Viewer landing page is kept in sync when an administrator rotates
# the token manually.
export AI_BROWSER_VIEWER_PAGE_FILE=/tmp/kasmvnc-www/index.html
node src/main/mcp_server.js &
MCP_PID=$!

echo "[docker] started authenticated MCP HTTPS endpoint (pid $MCP_PID)"
wait "$APP_PID"
