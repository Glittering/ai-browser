# Multi-Worker Docker + Remote MCP — Closeout Report

Date: 2026-12-13
Workspace: `ai-browser-element-pipeline`
Branch: `refactor/element-pipeline`
Baseline HEAD before this phase: `4d6d87841578a0db762812fb93de016dbc50a9ff`

## Executive result

PASS for the implemented multi-Worker topology and two-container integration acceptance on Apple Silicon Mac / Colima ARM64.

One Docker Engine now runs multiple independent AI Browser Worker containers. Each Agent is assigned its own Worker ID, Viewer port, HTTPS MCP port, Docker named volume, Electron/browser process, TLS CA, Viewer credential and MCP bearer token. There is no central control plane or scheduler.

## Runtime topology verified

| Runtime | Container | Viewer | MCP | Volume |
|---|---|---:|---:|---|
| Legacy production | `ai-browser` | 6080 | — | existing production volume |
| Agent A | `worker-a-ai-browser-1` | 6081 | 9233 | `worker-a_ai-browser-data` |
| Agent B | `worker-b-ai-browser-1` | 6082 | 9234 | `worker-b_ai-browser-data` |

All three containers were healthy at final verification and had restart count 0. The legacy production container remained on `ai-browser:local`; Worker containers used `ai-browser:multiworker-test`.

## Implemented changes

- Compose supports unique project IDs, generated container names, separate Viewer/MCP host ports and project-scoped named volumes.
- The existing MCP server exposes opt-in HTTPS Streamable HTTP for Docker, preserving native stdio as the default transport.
- Each MCP client session gets its own stateful MCP server/transport; existing 18 browse tools and their handler semantics are reused.
- Each Worker provisions an independent 256-bit Bearer Token under `/data/auth/mcp-token` with mode 0600.
- MCP listener uses the Worker's persisted HTTPS certificate, validates Host, enables SDK DNS-rebinding protection, applies body/session caps, and compares bearer tokens using constant-time digest comparison.
- Viewer Basic Auth remains independent and separately credentialed per Worker.
- Internal browser-control WebSocket 9223 remains bound to loopback and unpublished.
- `scripts/worker.sh` offers `up`, `stop`, `status`, `credentials` and `rotate-token`; stop does not delete the volume.
- Docker healthcheck requires the authenticated Viewer, authenticated MCP listener and private browser-control listener.

## Security and isolation acceptance

- Both MCP endpoints: anonymous 401, wrong Bearer 401, matching Worker Bearer 200.
- Both Viewer endpoints: anonymous 401, wrong Basic credentials 401, matching Worker credentials 200.
- Each Worker token hash differs; each Root CA fingerprint differs; each `/data` volume is different.
- Real MCP clients completed initialize, listed 18 tools and called `browse_tabs list` independently against each Worker.
- Both browsers were navigated to the same site with different URL markers; MCP readback returned each Worker's own current URL.
- Only intended host ports are published: 6080 for legacy production; 6081/9233 for Worker A; 6082/9234 for Worker B. Neither worker publishes 9223.
- Worker B stop/up preserved its named volume, MCP token and CA and returned healthy.
- Worker A token rotation generated a new MCP token and restored health without changing its CA or Viewer credentials.

## Automated verification

- Docker image build: PASS (ARM64; KasmVNC 1.5.2 package SHA256 verified).
- Runtime dependency install: PASS (`npm ci --omit=dev`, 105 packages, 0 vulnerabilities).
- Focused deployment/MCP tests: PASS, 17/17.
- Full Vitest regression: PASS, 121 files, 2112 tests, exit code 0.
- Node syntax checks: PASS.
- POSIX shell syntax checks: PASS.
- Compose render for two projects: PASS; project-specific volumes and port mappings differ.
- `git diff --check`: PASS.

## Operational usage

Configure `.env` with the NAS LAN IPv4 address in `AI_BROWSER_PUBLIC_HOST`, then run from the project root:

```bash
AI_BROWSER_IMAGE=ai-browser:local scripts/worker.sh up agent-a 6081 9233
AI_BROWSER_IMAGE=ai-browser:local scripts/worker.sh up agent-b 6082 9234
scripts/worker.sh status agent-a
scripts/worker.sh credentials agent-a
scripts/worker.sh rotate-token agent-a
scripts/worker.sh stop agent-a
```

Each worker needs unique host ports. `stop` removes the container/network but preserves the named volume. Removing the volume permanently deletes that Agent's profile, cookies, downloads, Viewer credentials, MCP token and CA.

## Known limits / not included

1. ChatGPT Hosted/cloud MCP cannot reach a private NAS IP or automatically trust a private per-Worker CA. A publicly reachable DNS endpoint, publicly trusted TLS certificate and deliberate secure network path (reverse proxy or supported private-network connector) remain separate deployment work. No tunnel or public proxy was created in this phase.
2. Current certificate generation requires an IPv4 host and emits an IP SAN. A public reverse proxy requires its own trusted edge certificate, Host/header forwarding and allowlisting via `AI_BROWSER_MCP_ALLOWED_HOSTS` as needed.
3. Target NAS/Linux and amd64 image acceptance are pending. Current Colima cannot create Chromium sandbox namespaces, so Linux launch uses `--no-sandbox`; Electron still runs as non-root on Docker bridge networking.
4. Client trust of each worker's Root CA and authenticated Viewer physical-client clipboard, native IME and reserved-shortcut acceptance are still manual.
5. Container and volume boundaries isolate processes/filesystem/profile stores, but Docker containers share the host Linux kernel. This is not VM-grade isolation for mutually untrusted tenants.
6. Capacity per NAS has not been benchmarked; each Worker runs a full Electron + Chromium + KasmVNC desktop.
7. Browser profiles/cookie stores are physically separated by distinct `/data` volumes and process instances. A direct cross-container cookie/localStorage content comparison was not performed in this acceptance.

## Final repository state

- Product decisions: D-016 to D-019 define per-Agent Workers, authenticated MCP, thin CLI lifecycle and hosted-network boundary.
- `docs/product/STATE.json`, `ROADMAP.md`, `REMOTE-DEPLOYMENT-BASELINE.md`, `docker/README.md` and `.planning/2026-12-13-multi-agent-workers/` updated.
- No commit, push or merge performed.
- The protected original `ai-browser` repository was not edited.
- The existing legacy production container/volume on 6080 remained untouched.