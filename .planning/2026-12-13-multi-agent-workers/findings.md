# Findings

## Confirmed baseline

- Existing Compose service has fixed `container_name: ai-browser`, Viewer host port `AI_BROWSER_WEB_PORT` default 6080, and named volume `ai-browser-data:/data`.
- Compose project names already namespace named volumes. Read-only config check showed `agent-a_ai-browser-data` and `agent-b_ai-browser-data`, but the fixed container name and fixed host-port defaults still collide.
- `AI_BROWSER_PORT` defaults to 9223 and is explicitly bound to `127.0.0.1`; its JSON-RPC protocol has no authentication. It must stay private.
- `src/main/mcp_server.js` implements the tool server over stdio and forwards browse tools to the internal WS endpoint. `server.json` only declares stdio today.
- `package-lock.json` resolves `@modelcontextprotocol/sdk@1.32.2`; the existing production image confirms SDK 1.32.2. The host `node_modules` symlink is stale (1.29.0), pointing at the protected original repository. Do not mutate that symlink target or use it as authoritative for new runtime API assumptions.
- SDK Streamable HTTP supports stateful sessions via `sessionIdGenerator` and per-session transports. SDK stateless mode explicitly rejects reusing one transport across requests, so each client needs its own stateful transport/server instance.
- The existing Viewer uses KasmVNC HTTPS Basic Auth and persistent per-volume TLS artifacts. Keep it independent from MCP bearer auth.
- The existing product plan explicitly excluded per-Agent containers and remote MCP at Docker closeout; this newly approved task supersedes those exclusions only for this scoped follow-up. Historical closeout plan remains unchanged.

## Minimal design selected

- Reuse the existing `mcp_server.js` tool definitions and handlers; expose them over Streamable HTTP only when `AI_BROWSER_MCP_TRANSPORT=http` is selected. Keep stdio unchanged for native/local MCP usage.
- Factor the existing MCP Server construction into a factory so each Streamable HTTP session gets its own Server + stateful transport. All sessions on one worker share the worker's single internal WS client/Agent identity; distinct containers have distinct Agent identities.
- Run the HTTP MCP server as a managed child alongside Electron inside the same container. It binds only the container interface and receives a separate published host port. Internal browser WS 9223 remains loopback and unpublished.
- MCP endpoint uses HTTPS with that worker volume's existing persistent TLS certificate, a separate 256-bit bearer token in `/data/auth/mcp-token` (0600), and host-header validation. Viewer Basic Auth remains separate.
- Compose project name is the worker identity and automatically namespaces the persistent volume. Remove fixed `container_name`; make image, Viewer host port and MCP host port configurable.
- Add a thin `scripts/worker.sh` for up/stop/status/credentials/token rotation; stop never deletes the volume.
- ChatGPT-hosted remote callers still need a network path to the NAS and a publicly trusted certificate (or a supported private network connector). A local-CA/private-IP endpoint is suitable for LAN clients that trust the per-worker CA, but is not automatically reachable/trusted by ChatGPT's hosted infrastructure. Document this honestly; don't add a tunnel/control plane in this phase.

## Required verification

- SDK-backed client initialize/list-tools/call-tool over HTTPS; invalid/missing bearer token returns 401.
- Two containers use unique published ports and unique named volumes; only intended Viewer and MCP ports are published.
- Real MCP calls drive separate browsers; use distinct site state/cookies/localStorage to prove isolation.
- Restart workers and verify they remain healthy and the token, TLS CA, and browser profile persist.
- Preserve the existing production container on host port 6080 throughout.
