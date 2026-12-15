#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
COMPOSE_FILE="$ROOT/compose.yaml"

usage() {
  cat <<'EOF'
AI Browser per-Agent worker helper

Usage:
  scripts/worker.sh up <worker-id> <viewer-host-port> <mcp-host-port>
  scripts/worker.sh stop <worker-id>
  scripts/worker.sh status <worker-id>
  scripts/worker.sh credentials <worker-id>
  scripts/worker.sh rotate-token <worker-id>

Examples:
  scripts/worker.sh up agent-a 6081 9233
  scripts/worker.sh up agent-b 6082 9234
  scripts/worker.sh credentials agent-a
  scripts/worker.sh stop agent-a

Each worker gets a separate Compose project, container, HTTPS CA, credentials
and persistent named volume. 'stop' preserves its volume; it never runs down -v.
Set AI_BROWSER_IMAGE to choose the image tag. The .env file must define
AI_BROWSER_PUBLIC_HOST as an unquoted NAS LAN IPv4 address. Ports are host-side
ports and must be unique per worker.
EOF
}

fail() {
  echo "[worker] $*" >&2
  exit 2
}

validate_id() {
  case "$1" in
    ''|*[!a-z0-9_-]*|[!a-z0-9]*) fail "worker-id must be lowercase [a-z0-9_-], start with a letter or digit, and contain no spaces" ;;
  esac
  [ "${#1}" -le 36 ] || fail "worker-id must be at most 36 characters"
}

compose() {
  docker compose -p "$WORKER_ID" -f "$COMPOSE_FILE" "$@"
}

worker_ports() {
  WEB_PORT="$2"
  MCP_PORT="$3"
  case "$WEB_PORT:$MCP_PORT" in
    *[!0-9:]*|'':*|*:'') fail "both host ports must be numeric" ;;
  esac
  [ "$WEB_PORT" -ge 1 ] 2>/dev/null && [ "$WEB_PORT" -le 65535 ] || fail "invalid Viewer host port: $WEB_PORT"
  [ "$MCP_PORT" -ge 1 ] 2>/dev/null && [ "$MCP_PORT" -le 65535 ] || fail "invalid MCP host port: $MCP_PORT"
  [ "$WEB_PORT" != "$MCP_PORT" ] || fail "Viewer and MCP ports must be different"
  export AI_BROWSER_WEB_PORT="$WEB_PORT"
  export AI_BROWSER_MCP_HOST_PORT="$MCP_PORT"
}

[ -f "$COMPOSE_FILE" ] || fail "compose.yaml not found: $COMPOSE_FILE"
[ -f "$ROOT/.env" ] || fail ".env missing; copy .env.example to .env and set AI_BROWSER_PUBLIC_HOST"
command -v docker >/dev/null 2>&1 || fail "Docker CLI is required"

ACTION="${1:-}"
[ -n "$ACTION" ] || { usage; exit 2; }
[ "$#" -ge 2 ] || { usage; exit 2; }
WORKER_ID="$2"
validate_id "$WORKER_ID"
export AI_BROWSER_AGENT_NAME="$WORKER_ID"
export AI_BROWSER_AGENT_SCOPE="$WORKER_ID"

case "$ACTION" in
  up)
    [ "$#" -eq 4 ] || { usage; exit 2; }
    worker_ports "$WORKER_ID" "$3" "$4"
    echo "[worker] starting $WORKER_ID (Viewer :$AI_BROWSER_WEB_PORT, MCP :$AI_BROWSER_MCP_HOST_PORT)"
    compose up -d --build
    PUBLIC_HOST="$(sed -n 's/^AI_BROWSER_PUBLIC_HOST=//p' "$ROOT/.env" | head -n 1)"
    [ -n "$PUBLIC_HOST" ] || fail "AI_BROWSER_PUBLIC_HOST is missing in .env"
    echo "[worker] Viewer: https://$PUBLIC_HOST:$AI_BROWSER_WEB_PORT"
    echo "[worker] MCP:    https://$PUBLIC_HOST:$AI_BROWSER_MCP_HOST_PORT/mcp"
    echo "[worker] credentials: scripts/worker.sh credentials $WORKER_ID"
    ;;
  stop)
    [ "$#" -eq 2 ] || { usage; exit 2; }
    compose down
    echo "[worker] $WORKER_ID stopped; its named data volume was preserved"
    ;;
  status)
    [ "$#" -eq 2 ] || { usage; exit 2; }
    compose ps
    ;;
  credentials)
    [ "$#" -eq 2 ] || { usage; exit 2; }
    echo "Viewer username: ai-browser"
    printf "Viewer password: "
    compose exec -T ai-browser cat /data/tls/viewer-password
    printf "MCP bearer token: "
    compose exec -T ai-browser cat /data/auth/mcp-token
    ;;
  rotate-token)
    [ "$#" -eq 2 ] || { usage; exit 2; }
    compose exec -T ai-browser rm -f /data/auth/mcp-token
    compose restart ai-browser
    compose ps
    echo "[worker] MCP token rotated. Retrieve the new token with:"
    echo "scripts/worker.sh credentials $WORKER_ID"
    ;;
  *)
    usage
    exit 2
    ;;
esac
