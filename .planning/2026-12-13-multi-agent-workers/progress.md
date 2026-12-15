# Progress — Multi-Agent Docker Workers

## 2026-12-13 — Complete

- User approved the reduced architecture: one Docker Engine, one independent AI Browser Worker container and persistent volume per Agent; thin CLI only; remote MCP; no control plane.
- All work was performed in `/Users/Zhuanz/Documents/trae_projects/ai-browser-element-pipeline`. The protected original repository was not edited. Existing dirty worktree state was preserved; no reset/clean/commit/push/merge was performed.
- Existing production container `ai-browser` on port 6080 remained healthy, `RestartCount=0`, image `ai-browser:local`, and was not recreated or reconfigured.

### Implementation

- Compose no longer hardcodes `container_name`; project IDs generate unique container names and named volumes.
- Viewer and MCP host ports are independently configurable; the same image is used by all Workers.
- Native stdio MCP remains the default. Docker enables HTTPS Streamable HTTP with independent stateful MCP sessions and the existing browse tool handlers.
- Every Worker gets a 256-bit bearer token in `/data/auth/mcp-token` (0600), its own Root CA/leaf certificate and Viewer Basic Auth credentials.
- MCP HTTPS listener validates Host headers, enables SDK DNS-rebinding protection, caps sessions at 32 and request bodies at 8 MiB, and uses timing-safe bearer comparison.
- Internal unauthenticated browser-control WebSocket 9223 remains loopback-only and is never published.
- `scripts/worker.sh` supports `up`, `stop`, `status`, `credentials` and `rotate-token`; stop preserves the named data volume.
- Docker healthcheck now checks authenticated Viewer, authenticated MCP and the private browser-control listener.
- Product decisions D-016–D-019, STATE.json, ROADMAP.md, REMOTE-DEPLOYMENT-BASELINE.md and docker/README.md were updated. The earlier Docker-only closeout plan remains a historical record.

### Build and automated tests

- Built `ai-browser:multiworker-test` for Apple Silicon Mac / Colima ARM64 using the project Dockerfile. KasmVNC 1.5.2 checksum verified. `npm ci --omit=dev`: 105 packages, 0 vulnerabilities.
- Focused multi-worker/MCP/Docker tests: 17/17 passed.
- Full Vitest regression: 121 test files, 2112 tests, all passed, exit code 0.
- Node syntax checks, POSIX shell syntax checks, Compose config checks and `git diff --check` passed.

### Two-worker integration acceptance

- Worker A: container `worker-a-ai-browser-1`, Viewer 6081, MCP 9233, volume `worker-a_ai-browser-data`.
- Worker B: container `worker-b-ai-browser-1`, Viewer 6082, MCP 9234, volume `worker-b_ai-browser-data`.
- Both Worker containers reached Docker `healthy`; their MCP runtimes use SDK 1.32.2.
- Both MCP services completed initialize, listed 18 tools and executed `browse_tabs list` successfully.
- Real MCP navigation/readback confirmed Worker A remained at `https://example.com/?worker=A` and Worker B at `https://example.com/?worker=B` before lifecycle persistence checks.
- Viewer Basic Auth and MCP Bearer auth for each Worker: anonymous 401, wrong credentials 401, matching credentials 200.
- Worker token hashes, Root CA fingerprints and `/data` volume names differ. Each worker config sets `AI_BROWSER_USER_DATA=/data/user-data` under its own volume.
- Published ports were exactly: production Viewer 6080; Worker A Viewer 6081 + MCP 9233; Worker B Viewer 6082 + MCP 9234. No Worker published internal 9223.
- Worker B `stop` + `up` preserved volume, MCP token and CA; recreated Worker became healthy.
- Worker A `rotate-token` changed the MCP token, Worker stayed healthy, and CA + Viewer credentials remained unchanged.
- `scripts/worker.sh up/status/stop/rotate-token` exercised. Credential values were not printed into the report.

### Known boundaries

- The NAS currently exposes private-LAN HTTPS using per-worker local CAs. ChatGPT Hosted/cloud MCP cannot reach a private LAN IP or trust a local CA automatically. Hosted access needs public DNS, publicly trusted TLS and an intentional secure network route or supported private-network connector. No tunnel/reverse proxy is provided here.
- The current certificate generator emits an IPv4 IP SAN; the deployment guide now documents this accurately. A future public reverse proxy needs its own trusted certificate and host/header forwarding configuration.
- Target NAS/Linux and amd64 acceptance remains pending. Current Colima cannot create Chromium OS sandbox namespaces; Linux launch explicitly uses `--no-sandbox` with Electron non-root and Docker bridge networking.
- Per-worker Root CA must be trusted on each Viewer/MCP client. Manual authenticated Viewer clipboard, native IME and reserved-shortcut acceptance remains pending.
- The browser/profile/cookie storage is separated by distinct `/data` volumes and runtime processes; specific cookie/localStorage contents were not independently compared cross-container during this acceptance.
- No commit, push or merge was made.