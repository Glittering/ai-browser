# Remote Deployment Baseline — Multi-Agent Workers (Historical Acceptance Record)

> Historical technical baseline for the completed multi-Worker experiment. The current user-approved operating scope is one existing Synology NAS instance and one container only. Do not treat the Worker expansion examples below as the current deployment runbook; use [SYNOLOGY-SINGLE-INSTANCE-GUIDE.md](SYNOLOGY-SINGLE-INSTANCE-GUIDE.md).

## Topology

One NAS/Linux host runs one Docker Engine. Every Agent gets its own Docker Compose project and complete AI Browser Worker container. Each Worker owns its Electron process, browser profile/cookies, downloads, TLS identity, Viewer credentials, MCP bearer token and persistent data volume.

| Worker | Viewer | MCP | Persistent volume |
|---|---:|---:|---|
| worker-a | 6081 -> 6080 | 9233 -> 9233 | worker-a_ai-browser-data |
| worker-b | 6082 -> 6080 | 9234 -> 9233 | worker-b_ai-browser-data |

The original single-worker production baseline on host port 6080 remains separate and was not modified during this acceptance run.

## Start and manage Workers

Copy .env.example to .env and set AI_BROWSER_PUBLIC_HOST to the host IP/DNS name used by clients. For this test Mac, it is 192.168.0.165.

    AI_BROWSER_IMAGE=ai-browser:local scripts/worker.sh up worker-a 6081 9233
    AI_BROWSER_IMAGE=ai-browser:local scripts/worker.sh up worker-b 6082 9234

The Worker ID is the Compose project name. Compose namespaces the named volume and generated container name.

    scripts/worker.sh status worker-a
    scripts/worker.sh credentials worker-a
    scripts/worker.sh rotate-token worker-a
    scripts/worker.sh stop worker-a

Stop preserves the data volume. Do not use down -v or remove the volume unless the Agent profile and credentials are intentionally being destroyed.

## Network and MCP security

Each Worker publishes only its Viewer host port (container 6080) and its authenticated MCP host port (container 9233).

The browser-control WebSocket on port 9223 is unauthenticated and remains bound to 127.0.0.1 inside its own container. It is never published.

Viewer: HTTPS Basic Auth; username ai-browser; independent generated password per Worker; password file /data/tls/viewer-password (0600).

MCP: HTTPS Streamable HTTP at https://<HOST>:<MCP-HOST-PORT>/mcp; independent 256-bit Bearer Token per Worker in /data/auth/mcp-token (0600); missing/wrong tokens return 401; sessions are stateful and independent. Native stdio MCP remains unchanged and is the default outside Docker.

Each Worker has its own local Root CA and server certificate under /data/tls. LAN/VPN clients must trust the relevant Worker CA.

ChatGPT Hosted/cloud MCP runtime cannot automatically reach a private NAS IP or trust a locally generated CA. Public DNS, publicly trusted TLS and an intentional secure route or supported private-network connector are required. No tunnel or reverse proxy is created automatically.

## Data isolation

Each Worker has an independent named /data volume containing user-data (Electron profile, cookies and sessions), downloads, tls (Root CA, private key, server certificate and Viewer credentials) and auth (MCP token).

Containers share the host Linux kernel; this is container/filesystem/process isolation, not a VM boundary.

## Real acceptance (2026-12-13, Apple Silicon Mac / Colima ARM64)

- Built test image ai-browser:multiworker-test. Production dependency install: 105 packages, 0 vulnerabilities.
- worker-a and worker-b both reached Docker healthy.
- Both authenticated MCP endpoints completed initialize, tools/list (18 tools) and browse_tabs list using runtime MCP SDK 1.32.2.
- Both Workers navigated to https://example.com with different query URLs; MCP readback confirmed each retained its own current URL.
- Both MCP and Viewer endpoints: anonymous 401, wrong credentials 401, matching per-Worker credentials 200.
- Bearer-token hashes, local CA fingerprints and /data volume names were distinct.
- Neither Worker published internal port 9223.
- Existing production container on 6080 remained healthy and unchanged.
- Worker B stop/up preserved its volume, token and CA and returned healthy; Worker A token rotation changed only the MCP token while preserving CA and Viewer credentials.
- Focused tests: Docker deployment 8, MCP HTTPS transport 4, multi-worker contracts 5 — 17/17 passed.
- Full Vitest regression: 121 test files, 2112 tests, exit code 0.
- Target NAS/Linux and amd64 acceptance remain pending.

## Remaining client/host acceptance

1. Trust each Worker CA on the target client OS/browser and validate Viewer/MCP certificates without bypass.
2. Re-test authenticated Viewer bidirectional clipboard, native IME composition and OS-reserved shortcut matrix on real Mac/Windows clients.
3. Test on the intended NAS/Linux host and amd64 architecture. Current Colima cannot create the Chromium namespaces required for its OS sandbox, so the container explicitly uses --no-sandbox. Do not claim Chromium OS sandbox is enabled here.