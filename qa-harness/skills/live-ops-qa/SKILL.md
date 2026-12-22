---
name: live-ops-qa
description: Blind E2E QA methodology for real-time WebGL (CesiumJS), WebRTC (WHEP), telemetry freshness, and multi-user incident coordination dashboards.
---

# Live-Ops Blind QA Skill

Use this skill when verifying live operational dashboards where DOM selector checks alone miss frozen video frames, misprojected WebGL coordinates, stale closures, or multi-actor race conditions.

## Core Methodology

1. **Strict Blindness**
   - `qa-harness/src/runner.ts` and `qa-harness/src/probes/*` never call `/api/dev/bugs`, never read `x-aegis-runtime-flags`, and never read `sessionStorage` to steal tokens.
   - Only external orchestrators (`npm run matrix` and `npm run bug`) toggle `/api/dev/bugs`.

2. **Four Perceptual & Multi-Actor Oracles**
   - **Cesium Geospatial Probe (`cesium-probe.ts`)**: Waits for tile + request settlement across 3 consecutive checks, verifies the WebGL canvas bounding box (`>= 200x200`) and non-uniform PNG capture (`> 8 KB`), checks entity cartographic Haversine distance (`<= 25m`), non-null screen projection (`<= 4px`), and airborne camera FOV ground wedges (`fov:<id>`).
   - **WebRTC Video Probe (`video-probe.ts`)**: Uses a typed `page.evaluate` callback (zero nested helpers) to sample `<video>` frames onto an offscreen `64x36` canvas and read `getVideoPlaybackQuality().totalVideoFrames`, 64-bit dHash, and mean RGB values. Verifies live motion, drone switch identity (`headerSwitched && (trackChanged || urlChanged) && (hamming >= 4 || chromaDelta > 3.0)`), plus fault and recovery honesty for `video-freeze`, `video-stutter`, and `video-degrade`.
   - **Telemetry & Freshness Probe (`telemetry-probe.ts`)**: Drives `drone-1` takeoff (failing loudly if takeoff does not reach `>= 12m`), verifies cross-drone isolation against `drone-2`, injects runtime custom telemetry (`gas_sensor`), asserts labels/number/boolean rendering, injects `socket-delay` and `sim-offline` faults asserting honest degradation and recovery back to `live`, and lands `drone-1` cleanly.
   - **Multi-Actor Probe (`multiuser-probe.ts`)**: Orchestrates 5 browser contexts (`OwnerDesktop`, `FireMobile`, `MedicMobile`, `LateJoinMobile`, `Outsider`) with global `pageerror`/`console.error` capture (`INV-L1-ZERO-RUNTIME-ERRORS`). Tests trusted rapid double-click join idempotency, mobile ergonomics (`>= 44px` bottom nav, `>= 11px` font size, `>= 48px` urgent banner), UI-driven pin and boundary creation + superseding with cross-client convergence on both `OwnerDesktop` and `MedicMobile`, honest urgent-order acknowledgement counts, offline outbox reconnect recovery (zero self-duplication, `Queued` cleared), late-joiner SitRep catch-up pill/modal, outsider lockout + post-close `410`, and rendered `IncidentReviewPage` DOM timeline ordering, scrubber movement, and semantic actor attribution.

3. **Commands & Environment Variables**
   - `npm run verify` — runs blind verification and writes timestamped reports under `reports/<runId>/` plus a copy under `reports/latest/`.
   - `npm run matrix` — runs clean baseline (`0` bugs) followed by each catalog bug toggled externally one at a time, writing `reports/matrix-summary.md` and cleaning bugs in `finally`.
   - `npm run bug -- list | enable <ID...> | disable <ID...> | clear` — manages `/api/dev/bugs` for external testing.
   - `npm run explore` — runs `llm-explorer.ts` (Symbolic Failure Triage & Follow-Up Hypothesis Generator) on `reports/latest/report.json` and writes `triage.md`.
   - Environment variables: `APP_URL` (default `http://localhost:4010`), `API_URL` (default `http://localhost:4000`), `REPORT_DIR`, optional `OPENROUTER_API_KEY` / `OPENROUTER_MODEL`, optional `GEMINI_API_KEY` / `GEMINI_MODEL` (sent via `x-goog-api-key` header).

4. **Control API Fault Endpoints Used by Probes**
   - `POST /api/control/video` (`{ action: 'start' }`)
   - `POST /api/control/sim` (`{ action: 'reset' | 'start' }`)
   - `POST /api/control/command` (`{ deviceId, type: 'takeoff' | 'land' }`)
   - `GET /api/control/state`
   - `POST /api/control/custom-telemetry` / `DELETE /api/control/custom-telemetry`
   - `POST /api/control/fault` (`video-freeze`, `video-stutter`, `video-degrade`, `socket-delay`, `sim-offline`) / `DELETE /api/control/fault`
