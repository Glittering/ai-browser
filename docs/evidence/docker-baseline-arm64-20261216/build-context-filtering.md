# Docker build-context filtering evidence — 2026-12-16

## Scope

This is a narrowly scoped D1 change. It excludes repository-local one-off probe and logo/source-design files from the Linux container build context. It does not change runtime code, production dependencies, the system package list, deployment topology, or browser behavior.

## Evidence for the exclusion

- `tools/_oneoff/` measured approximately 37 MB; `tools/_oneoff/logo_concepts/` alone measured approximately 35 MB and contains one-off visual/logo exploration images.
- Source searches found references to these files in comments and build-history explanations, but no runtime module load/import of `tools/_oneoff/`.
- `tools/coverage_probe.cjs` is referenced by `package.json` scripts and was explicitly kept in the image. The rule does not exclude the entire `tools/` directory.
- The regression test requires the exact `tools/_oneoff/` pattern, rejects a broad `tools` pattern, and verifies that `tools/coverage_probe.cjs` remains present.

## Test-first sequence

1. Added the one-off exclusion contract to `tests/test_docker_build_context.js`.
2. RED: 9 tests ran; 8 passed and the new contract failed because `.dockerignore` did not exclude `tools/_oneoff/`.
3. Added the single exact `tools/_oneoff/` rule to `.dockerignore`.
4. GREEN: build-context tests 9/9.
5. Docker focused suite 22/22; full `npm test`: 131 files / 2,353 tests passed.

## Build measurements

Image: `ai-browser:d1-arm64-context-filtered-20261216`

Image ID: `sha256:202129d3bec823aba8b890bffc115ba8b9853ed4e9394f7d52c910f204444bf3`

Platform: Linux/arm64, Docker Server 29.5.2, Buildx 0.34.1 / BuildKit 0.30.0 in Colima.

| Metric | Before filtering | After filtering |
|---|---:|---:|
| BuildKit `source.local` context record | about 42.7 MB | 3.838 MB |
| `COPY --chown=node:node . .` layer | 42.5 MB | 3.61 MB |
| `docker image inspect .Size` | 637,309,600 B | 604,215,543 B |
| `docker image save` tar | 637,334,016 B | 604,240,384 B |

The filtered build-context record is approximately 91.01% smaller. The large `COPY . .` layer is approximately 91.51% smaller. The packed/export image content decreases by 33,093,632 B (5.19%) relative to the previous full ARM64 build.

Compared with the old production ARM64 image (`docker image save` tar 743,415,808 B), the filtered candidate is smaller by 139,175,424 B (18.72%). This packed/export metric is not a claim about total host disk release under the containerd image store.

The current `docker system df -v` snapshot shows the first full candidate at 2.08 GB (shared 2.033 GB / unique 42.61 MB) and the filtered candidate at 2.00 GB (shared 1.999 GB / unique 5.01 MB). These images share the same base/runtime layers, so this pair demonstrates the unique contribution of the filtered copy layer; it should not be generalized to independent image installation on a clean daemon.

The build used a temporary Dockerfile to substitute only external download endpoints (APT mirror, pinned official Kasm S3 release asset, Electron mirror). Package lists, Node/Electron/Kasm versions, ownership steps, and runtime instructions remained equivalent to the production Dockerfile. The production Dockerfile was not modified to hard-code these mirrors.

## Runtime acceptance

A separate Compose project `ai-browser-d1-context-filtered` used a new named data volume and localhost-only ports 16086 (Viewer) and 19239 (MCP).

- First start reached `healthy` in about 5 seconds; RestartCount=0; OOMKilled=false.
- Viewer authentication: 200; unauthenticated Viewer request: 401.
- MCP `initialize` / `tools/list`: 200; 18 tools; unauthenticated MCP request: 401.
- Browser navigation reached `https://example.com/`; page tree reported title `Example Domain`, DOM source `complete`, and `read_ok=true`.
- `tools/coverage_probe.cjs`, `src/main/index.js`, and Docker entrypoint files were present; `tools/_oneoff/` was absent.
- `/app` and `/data` belonged to uid 1000; Electron `chrome-sandbox` remained root-owned mode 4755.
- Host port bindings were only `127.0.0.1`; internal CDP/control port 9223 remained unpublished.
- The test-created Agent tab was closed; only the default human Baidu tab remained.

## Remaining gates

This proves the filtering change on the Apple Silicon M4 / Colima ARM64 environment only. It does not complete D1 or D0: native x86_64 AMD64 runtime and Synology ARM64 4 GB NAS validation remain outstanding. No NAS settings, production containers, or production data volumes were changed.
