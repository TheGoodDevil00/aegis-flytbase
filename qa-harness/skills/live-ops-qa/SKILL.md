---
name: live-ops-qa
description: Blind E2E QA methodology for real-time WebGL (CesiumJS), WebRTC (WHEP), telemetry freshness, and multi-user incident coordination dashboards.
---

# Live-Ops Blind QA Skill

Use this skill when verifying live operational dashboards where DOM selector checks alone miss frozen video frames, misprojected WebGL coordinates, stale closures, security leaks, or multi-actor race conditions.

## Core Methodology

1. **Strict Blindness**
   - `qa-harness/src/runner.ts` and `qa-harness/src/probes/*` never call `/api/dev/bugs`, never read `x-aegis-runtime-flags`, and never read `sessionStorage` to steal tokens.
   - Only external orchestrators (`npm run matrix`, `npm run bug`, `npm run stability`) toggle `/api/dev/bugs`.

2. **Scenario-Scoped Error Filtering**
   - Both uncaught `pageerror` and unexpected `console.error` fail `INV-L1-ZERO-RUNTIME-ERRORS`.
   - Expected fault noise (`video-fault`, `offline-client`, `expected-auth-denial`) is only ignored inside explicit `ctx.withExpectedFault(...)` blocks.

3. **Four Perceptual & Multi-Actor Oracles**
   - **Cesium Geospatial Probe (`cesium-probe.ts`)**: Waits for tile + request settlement across 3 consecutive checks, verifies the WebGL canvas bounding box (`>= 200x200`) and non-uniform PNG capture (`> 8 KB`), checks entity cartographic Haversine distance (`<= 25m`), non-null screen projection (`<= 4px`), and airborne camera FOV ground wedges (`fov:<id>`).
   - **WebRTC Video Probe (`video-probe.ts`)**: Samples `<video>` frames onto an offscreen `64x36` canvas and reads `getVideoPlaybackQuality().totalVideoFrames`, 64-bit dHash, and mean RGB values. Verifies live motion, drone switch identity (`headerSwitched && (trackChanged || urlChanged) && (hamming >= 4 || chromaDelta > 3.0)`), plus fault and recovery honesty for `video-freeze`, `video-stutter`, and `video-degrade`.
   - **Telemetry & Fault Probe (`telemetry-probe.ts`)**: Drives `drone-1` takeoff (`>= 12m`), verifies cross-drone isolation against `drone-2`, injects runtime custom telemetry (`gas_sensor`), asserts dynamic rendering, and cycles `socket-delay` and `sim-offline` through honest degradation and recovery back to `live`.
   - **Multi-Actor Probe (`multiuser-probe.ts`)**: Orchestrates 5 browser contexts (`OwnerDesktop`, `FireMobile`, `MedicMobile`, `LateJoinMobile`, `Outsider`). Verifies double-click join idempotency, mobile ergonomics (`>= 44px` tabs, `>= 48px` urgent alert), UI-driven pin & superseded boundary convergence, 1-to-1 direct message confidentiality, CDP 3G field-network throttling (`350ms` latency, `64 KB/s` down) on urgent order acknowledgements, in-browser ARIA semantic accessibility (`role="status"`, `aria-live="assertive"`, zero unlabeled controls), offline outbox recovery, late-joiner SitRep and superseded-boundary consistency, black-box WebSocket wire verification for post-close telemetry revocation, outsider `401`/`403`/`410` lockout, and rendered `IncidentReviewPage` DOM timeline ordering and scrubbing.

4. **Commands**
   - `npm run verify` — runs one blind verification pass (`reports/latest/report.md`).
   - `npm run matrix` — runs clean baseline (`0` bugs) plus all 11 single-cause bugs toggled externally (`reports/matrix-summary.md`).
   - `npm run stability -- --runs 10` — runs clean baseline N times to measure pass rate, false-alarm rate, and duration spread (`reports/stability-summary.md`).
   - `npm run soak -- --minutes 30` — tracks Chromium JS heap, DOM node count, and Cesium entity count over sustained incident activity (`reports/soak-summary.md`).
   - `npm run explore -- --max-steps 10` — runs the budgeted goal-driven Playwright browser explorer using only semantic accessibility roles/labels (zero `data-testid`) (`reports/explorer/explorer-report.md`).
   - `npm run bug -- list | enable <ID...> | disable <ID...> | clear` — manages `/api/dev/bugs` for external demos.
