# Synology D1 ARM64 candidate validation — blocked

**Observation time:** 2026-12-16, 13:11:59 CST  
**Result:** transfer and archive-integrity checks PASS; DSM image import and candidate runtime validation BLOCKED. This is not a NAS PASS.

## NAS identity

- Model: Synology DS124
- DSM: 7.2.2-72806
- Container Manager: 24.0.2-1543
- CPU: Realtek RTD1619B, 4 cores, 1.7 GHz
- Physical memory: 4096 MB

These values were read from the authenticated DSM Info Center UI.

## Candidate

- Tag: ai-browser:d1-arm64-context-filtered-20261216
- Image ID: sha256:202129d3bec823aba8b890bffc115ba8b9853ed4e9394f7d52c910f204444bf3
- Platform: linux/arm64
- Layers: 24
- Candidate packed OCI export: 604,240,384 bytes
- Compatibility Docker Archive: 1,336,588,288 bytes
- Docker Archive SHA-256: b57f801cab7f5e12059b0e4abed37c7a934a5d0d0d216e16c9ad9cbbb97e32cb
- Gzip transfer package: 626,936,104 bytes
- Gzip SHA-256: c843ecf7c8afbd9d3362066d6cf65943479f77bc1326d67b7409e068114be65a

The traditional Docker Archive was generated from the exact candidate image using an isolated Docker Engine 20.10.23 helper on the Mac. The same legacy engine loaded it back and verified the image ID and linux/arm64 platform. This was a format-compatibility conversion, not an image rebuild.

## Transfer and NAS-side integrity

The transfer directory is the dedicated share:

/volume1/docker/ai-browser-d1-synology-validation

The gzip package was split into 19 files, each no larger than 32 MiB. File Station's upload task monitor showed all 19 transfer parts at 100% / completed.

A temporary Python helper container on the NAS reassembled and checked the files. Its Container Manager log recorded:

- GZIP_VERIFY=PASS
- gzip byte count: 626936104
- gzip SHA-256: c843ecf7c8afbd9d3362066d6cf65943479f77bc1326d67b7409e068114be65a
- TAR_VERIFY=PASS
- Docker Archive byte count: 1336588288
- Docker Archive SHA-256: b57f801cab7f5e12059b0e4abed37c7a934a5d0d0d216e16c9ad9cbbb97e32cb
- DOCKER_ARCHIVE_PLATFORM=linux/arm64
- DOCKER_ARCHIVE_LAYERS=24
- DOCKER_ARCHIVE_TAG=ai-browser:d1-arm64-context-filtered-20261216
- Disk free before unpack: 426537684992 bytes

This proves the transferred archive was reassembled and verified on the NAS. It does not prove the Docker daemon imported it.

## Import attempts and observed result

1. The DSM Container Manager Images → Operations → Import → From File → From this DSM path was opened using the already-authenticated original Native AI Browser session.
2. The traditional Docker Archive was selected in the dedicated share. The File Chooser's selected row reported the expected 1.24 GB TAR file.
3. The chooser entered a persistent masked state and did not complete the import callback. The independent Images list remained at 16 items and did not show the candidate tag. Refreshed Container Manager event logs had no corresponding Add Image event.
4. The stuck chooser was cancelled. This closed the chooser UI only; it did not delete the archive or change any Docker image.
5. A separate, uncommitted helper-container wizard was opened to consider an isolated Docker-socket load path. It remained in a loading overlay with no in-flight browser resource request. The wizard was closed without creating a container. No Docker socket was mounted, no privileged helper was started, and no Docker API operation was issued.
6. A fresh DSM tab could read the authenticated desktop, but Container Manager failed to produce a visible app window. The taskbar item remained in a launched/loading state. The Container Manager UI page's main-thread actions then became intermittently unresponsive.

## Final DSM network health probe

At 2026-12-16 13:11:59 CST, from the Mac on the same LAN:

- TCP 5000: connection succeeded
- TCP 5001: connection succeeded
- TCP 22: connection succeeded
- HTTP HEAD http://192.168.0.35:5000/: timed out after 4 seconds with 0 response bytes
- HTTP HEAD http://192.168.0.35:5000/webman/index.cgi: previously timed out after 5 seconds with 0 response bytes
- HTTPS HEAD https://192.168.0.35:5001/: TLS handshake timed out

The NAS host is reachable at the TCP layer, but its DSM HTTP/HTTPS services were not returning responses. SSH public-key authentication had previously been rejected; no username/password guessing or credential bypass was attempted.

## Isolation and safety

- Existing NAS projects ai-browser-nas-test, jc_server, and panzhongbao were not modified.
- Existing container ai-browser-synology-test remained untouched and running.
- No existing container, image, network, project, or volume was stopped, deleted, overwritten, or pruned.
- Two task-created reassembly helper containers remain stopped: ai-browser-d1-image-reassembly-20261216 and ai-browser-d1-legacy-archive-reassembly-20261216.
- The Mac-side Docker 20.10.23 compatibility-conversion helper container ai-browser-d1-archive-compat-v2 was removed after archive conversion. The candidate image tag and both local archive files were verified present afterward; the temporary dind image was left intact. No global prune was run.
- The dedicated validation folder, uploaded parts, and candidate archive were preserved. No cleanup was attempted while DSM was unavailable.
- No candidate-based NAS container was created. Viewer, MCP, browsing, restart, and resource tests on the new candidate therefore remain unrun.

## AMD64 scope

The user explicitly deferred native x86_64 Linux testing for now. Record this as DEFERRED BY USER / NOT TESTED, not PASS. Existing QEMU failure on the ARM64 Mac remains non-evidence about native AMD64 support.

## Acceptance

| Item | Status |
|---|---|
| NAS identity and 4 GiB hardware read | PASS |
| Candidate archive transfer | PASS |
| NAS-side gzip and Docker Archive integrity | PASS |
| Candidate imported into NAS Docker daemon | BLOCKED / NOT VERIFIED |
| Candidate NAS container starts | NOT RUN |
| NAS Viewer / MCP / browser functionality | NOT RUN |
| NAS restart, persistence, and resource checks | NOT RUN |
| Native AMD64 Linux runtime test | DEFERRED BY USER / NOT TESTED |

D1 is not DONE. Resume from the preserved archive after DSM HTTP/HTTPS service is responsive again. Do not re-upload the verified 19 parts unless their presence or hashes have actually been lost.
