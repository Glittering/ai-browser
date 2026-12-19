# ARM64 Docker baseline evidence — 2026-12-16

Target: `ai-browser:d1-arm64-full-20261216` (`sha256:c417a6dae0fab056e8621f3495c3918ecbe8cf3977f144d1f51ec03b9e444aac`, Linux/arm64, Docker Server 29.5.2 / containerd image store).

Host: Apple M4, Colima VM 4 vCPU / 6 GiB RAM. This is not the Synology 4 GiB NAS result.

Inventory: 347 installed Debian packages; 105 production Node package directories excluding the `/app` root; 3 direct production dependencies; 4 declared development dependencies (not installed in the production image).

The complete package/version inventory is in `debian-installed-packages.tsv`. Production dependency paths and the full npm tree are in `node-production-package-paths.txt` and `node-production-dependency-tree.json`.

Runtime measurements and their conditions are recorded in `docs/PLAN_RUNTIME_EFFICIENCY_AND_GAME_CONTROL.md`. Idle measurements retain the default Baidu home tab created at startup; they are not a zero-tab baseline. The example.com load sample used one agent-created tab; after closing it, RSS remained about 18 MiB above the earlier idle plateau for at least 60 seconds, so no leak conclusion is drawn.


The later D1 build-context filtering experiment is documented in `build-context-filtering.md`. It excludes only the one-off `tools/_oneoff/` directory, keeps `tools/coverage_probe.cjs`, reduces the BuildKit context record from about 42.7 MB to 3.838 MB, and verifies the filtered candidate image in an isolated ARM64 Compose project.