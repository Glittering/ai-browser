# ER-013 — Public Engineering Acceptance Summary

Date: 2026-12-12
Status: ACCEPTED — P1 through P5

## Scope and result

ER-013 closed the recorded executable and code-level residuals for the element-observation pipeline. The accepted work covers test lifecycle correctness, public-runtime fault injection, AX/frame provenance and failure containment, screen-reader-only semantic text coverage, and durable atomic publication of supervisor artifacts.

## Verification

| Verification | Result |
|---|---:|
| Full Vitest suite | 116/116 files; 2,081/2,081 tests; exit 0 |
| ER-010B standalone Node suites | 198/198 tests; exit 0 |
| Real Electron public-API fault-injection E2E | 22/22 assertions passed |
| Real Electron read-coverage suite | 104/104 checks passed |
| Freeze16 source identity | 71/71 entries verified |

## Accepted engineering outcomes

- Test setup now generates only the PNG assets required by the test lifecycle and preserves release icon outputs.
- Public API fault-injection tests exercise DOM and AX failure boundaries in a real Electron process.
- Optional post-acquisition frame/context enrichment failures no longer discard a successfully acquired primary AX tree. Frame records are normalized once and shared consistently with coverage accounting.
- Screen-reader-only text is represented as non-visible semantic content without leaking hidden descendants into rendered labels.
- Supervisor marker and terminal publication now fsync the containing directory after atomic rename; process-kill/restart tests cover the durable publication boundaries and replay refusal.

## Explicit limitations

- Physical power-loss durability has not been tested. Process termination and restart are not equivalent to power loss, kernel crash, or storage-cache loss. Durability beyond the tested filesystem/process boundary remains **UNVERIFIED**.
- The accepted performance campaign evidence is bound to its earlier frozen source identity, not Freeze16. It must not be represented as a benchmark of the Freeze16 snapshot.
- No new performance campaign is authorized by this summary. Any later campaign requires a fresh source-bound prelaunch review and separate one-use authorization.

## Evidence handling

This document is a concise public derivative of the accepted local engineering records. Machine-specific filesystem inventories, temporary paths, diagnostic-report names, raw host snapshots, and private campaign artifacts are intentionally not included in the public export. Their original local copies remain unchanged. The public manifest records hashes of this derivative and the public allowlist; it does not claim to hash or reproduce the private originals.
