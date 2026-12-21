---
name: live-ops-qa
description: Blind neurosymbolic E2E QA methodology for real-time WebGL (CesiumJS), WebRTC (WHEP), telemetry freshness, and multi-user incident coordination dashboards.
---

# Live-Ops Neurosymbolic QA Skill

Use this skill when verifying live operational dashboards where traditional DOM selector checks miss frozen video frames, misprojected WebGL coordinates, stale closures, or multi-actor race conditions.

## Core Methodology

1. **Strict Blindness**
   - The verifier (`qa-harness/src/runner.ts`) never reads bug flags, `/api/dev/bugs`, or feature-flag headers.
   - It runs the exact same user journeys against clean baselines and mutated builds.

2. **Four Symbolized Perceptual Oracles**
   - **Cesium Geospatial Probe (`cesium-probe.ts`)**: Waits for tile + request settlement across 3 animation frames (no `networkidle`), inspects `window.__aegisMapProbe.listEntities()`, checks Haversine distance against ground truth (`<= 25m`), pixel projection (`<= 4px`), and airborne camera FOV ground wedges.
   - **WebRTC Video Probe (`video-probe.ts`)**: Samples `<video>` frames onto an offscreen `64×36` canvas to compute painted frame rate, mean pixel delta, 64-bit dHash, and mean RGB shift. Catches stuck stream switches and frozen video falsely claiming `Live`.
   - **Telemetry & Freshness Probe (`telemetry-probe.ts`)**: Drives drone takeoff, checks cross-drone switch isolation, injects arbitrary runtime custom telemetry fields, and applies `socket-delay` / `sim-offline` faults to assert honest degradation (`Live` → `Delayed` → `Stale` → `Disconnected`).
   - **Multi-Actor Probe (`multiuser-probe.ts`)**: Orchestrates 4 simultaneous browser contexts (`OwnerDesktop`, `FireMobile`, `MedicMobile`, `Outsider`) to test double-click join idempotency, mobile ergonomics (`>= 44px` touch targets, zero overflow), spatial marker convergence + superseding, honest urgent-order ack persistence, offline outbox reconnect recovery, security isolation (`401/403`, post-close `410`), and chronological immutable audit integrity.

3. **Mutation-Guided Catching Matrix (`npm run matrix`)**
   - Step 0: Run blind verifier with 0 bugs active → must exit `0` (`HEALTHY`, 0 false positives).
   - Steps 1..N: Activate each realistic mutant one at a time externally and re-run the exact same blind verifier → must exit `1` (`UNHEALTHY`) with invariant evidence and screenshot.

4. **Compact Symbolic LLM Triage (`npm run explore`)**
   - Feeds summarized symbolic violations (~85% fewer tokens than raw DOM/screenshots) to OpenRouter or Gemini to classify `strong_catch` vs `likely_flake` and propose exploratory edge cases.
