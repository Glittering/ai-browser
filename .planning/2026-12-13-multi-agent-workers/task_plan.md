# Multi-Agent Docker Workers — Task Plan

## Goal

Extend the single-worker Docker deployment into a simple repeatable topology: one Docker Engine on a NAS/Linux host, one independent AI Browser container and persistent data volume per Agent, plus an authenticated HTTPS MCP endpoint per Worker. No control plane, scheduler, shared tenant database, or per-Agent Docker Engine.

## Guardrails

- [x] Work only in the element-pipeline workspace; protected original repository untouched.
- [x] Preserve existing production container on port 6080 and its data volume.
- [x] Keep the unauthenticated browser-control WebSocket loopback-only and unpublished.
- [x] Keep HTTPS and Viewer Basic Auth; add separate per-Worker MCP Bearer authentication.
- [x] Give each Worker independent Viewer credentials, MCP token, TLS CA and /data volume.
- [x] Reuse the existing MCP browse-tool implementation and preserve stdio compatibility.
- [x] No central control plane.

## Phases

- [x] Phase 1 — inspect SDK, server lifecycle, TLS generation and Docker constraints; settle on HTTPS Streamable HTTP with stateful per-client sessions.
- [x] Phase 2 — make Compose multi-instance (generated container names, unique host ports, isolated project volumes and per-worker identity/secrets); add worker lifecycle helper.
- [x] Phase 3 — add authenticated HTTPS Streamable HTTP MCP endpoint per Worker; keep internal browser WS private; add token retrieval and rotation.
- [x] Phase 4 — add focused tests for Compose isolation, token auth, host validation, MCP protocol sessions and worker lifecycle contracts.
- [x] Phase 5 — build and run two independent Worker containers alongside the existing production container; test real MCP initialization/tool calls, independent browser navigation, Viewer/MCP authentication, volume/CA/token isolation, stop/up persistence and token rotation.
- [x] Phase 6 — update product decisions, STATE, roadmap, deployment baseline, Docker README and closeout report.

## Acceptance results

1. PASS — two Workers coexist on one Docker Engine with unique host ports and Compose-namespaced persistent volumes.
2. PASS — each Worker has a distinct container/Electron process, /data mount, TLS CA, Viewer credential and MCP token. Both configure AI_BROWSER_USER_DATA under their own /data/user-data.
3. PASS — only Viewer and authenticated MCP ports are published; internal browser control WS 9223 remains private.
4. PASS — each MCP endpoint completes initialize, lists all 18 tools and executes browse_tabs; real navigate/readback shows independent browser navigation state.
5. PASS — both Viewer and MCP endpoints return 401 for anonymous and wrong credentials, and 200 for the matching Worker credentials.
6. PASS — stop/up preserves the named volume, MCP token and CA; token rotation changes the MCP token while preserving CA and Viewer credentials.
7. PASS — existing production container on 6080 stayed healthy and untouched.
8. PASS — focused tests 17/17; full regression 121 files / 2112 tests / exit 0.

## Remaining external/environment acceptance

- ChatGPT Hosted/cloud reachability is not provided by a private LAN IP and local CA alone. It requires public DNS, publicly trusted TLS and an intentional secure network path or supported private-network connector.
- Target NAS/Linux host and amd64 build remain untested; the current Colima runtime requires Chromium --no-sandbox because the required namespaces are unavailable.
- Client-side per-Worker CA trust and authenticated Viewer UI clipboard/IME/physical shortcut acceptance remain manual.

## Architecture and capacity notes

- Worker ID is the Compose project name. Choose unique Viewer and MCP host ports per Worker.
- One full Electron + Chromium + KasmVNC desktop runs per Worker; actual safe worker count depends on target NAS RAM/CPU and has not been load-tested.
- Docker containers share the host Linux kernel; this is not VM-grade isolation for mutually untrusted tenants.