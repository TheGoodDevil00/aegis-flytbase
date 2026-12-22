import type { Page } from 'playwright';
import { safeScreenshot, type ProbeContext, type VideoPerceptionSample } from '../types.js';

async function fetchControlOk(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Control API ${init?.method ?? 'GET'} ${url} failed with HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  return res;
}

export async function waitForCondition(
  fn: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs = 250,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn().catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return fn().catch(() => false);
}

export async function sampleVideoPerception(page: Page, durationMs = 2200): Promise<VideoPerceptionSample> {
  // Typed arrow function with ZERO nested function or arrow declarations inside
  // so tsx/esbuild keepNames never emits __name() inside the serialized browser script.
  return page.evaluate(async (ms: number): Promise<VideoPerceptionSample> => {
    const el = document.querySelector('[data-testid="video-player"]');
    const pill = document.querySelector('[data-testid="video-freshness-pill"]');
    const tile = el ? el.closest('.video-tile') : null;
    const headerEl = tile ? tile.querySelector('.video-header') : null;
    const headerText = headerEl && headerEl.textContent ? headerEl.textContent.trim() : '';
    const freshnessPillText = pill && pill.textContent ? pill.textContent.trim() : '';
    const freshnessState = (pill && pill.getAttribute('data-freshness')) || 'unknown';

    if (!(el instanceof HTMLVideoElement)) {
      return {
        enabled: false,
        videoWidth: 0,
        videoHeight: 0,
        paintedFrames: 0,
        effectiveFps: 0,
        meanPixelDelta: 0,
        dHashStart: '',
        dHashEnd: '',
        meanRgbStart: [0, 0, 0],
        meanRgbEnd: [0, 0, 0],
        streamTrackId: null,
        streamUrlAttr: el ? el.getAttribute('data-stream-url') : null,
        headerText,
        freshnessPillText,
        freshnessState,
        canvasCaptureError: false,
      };
    }

    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 36;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const pixels = 64 * 36;
    let canvasCaptureError = false;

    const qStart = typeof el.getVideoPlaybackQuality === 'function' ? el.getVideoPlaybackQuality() : null;
    const startQuality = qStart ? qStart.totalVideoFrames : 0;

    let startData = new Uint8ClampedArray(pixels * 4);
    let dHashStart = '';
    let meanRgbStart: [number, number, number] = [0, 0, 0];

    if (ctx && el.videoWidth > 0 && el.videoHeight > 0) {
      try {
        ctx.drawImage(el, 0, 0, 64, 36);
        startData = ctx.getImageData(0, 0, 64, 36).data;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let i = 0; i < startData.length; i += 4) {
          r += startData[i];
          g += startData[i + 1];
          b += startData[i + 2];
        }
        meanRgbStart = [r / pixels, g / pixels, b / pixels];
        for (let row = 0; row < 8; row++) {
          for (let col = 0; col < 8; col++) {
            const x1 = Math.floor((col / 9) * 64);
            const x2 = Math.floor(((col + 1) / 9) * 64);
            const y = Math.floor((row / 8) * 36);
            const i1 = (y * 64 + x1) * 4;
            const i2 = (y * 64 + x2) * 4;
            const l1 = 0.299 * startData[i1] + 0.587 * startData[i1 + 1] + 0.114 * startData[i1 + 2];
            const l2 = 0.299 * startData[i2] + 0.587 * startData[i2 + 1] + 0.114 * startData[i2 + 2];
            dHashStart += l1 > l2 ? '1' : '0';
          }
        }
      } catch {
        canvasCaptureError = true;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, ms));

    const qEnd = typeof el.getVideoPlaybackQuality === 'function' ? el.getVideoPlaybackQuality() : null;
    const endQuality = qEnd ? qEnd.totalVideoFrames : 0;

    let endData = new Uint8ClampedArray(pixels * 4);
    let dHashEnd = '';
    let meanRgbEnd: [number, number, number] = [0, 0, 0];

    if (ctx && el.videoWidth > 0 && el.videoHeight > 0) {
      try {
        ctx.drawImage(el, 0, 0, 64, 36);
        endData = ctx.getImageData(0, 0, 64, 36).data;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let i = 0; i < endData.length; i += 4) {
          r += endData[i];
          g += endData[i + 1];
          b += endData[i + 2];
        }
        meanRgbEnd = [r / pixels, g / pixels, b / pixels];
        for (let row = 0; row < 8; row++) {
          for (let col = 0; col < 8; col++) {
            const x1 = Math.floor((col / 9) * 64);
            const x2 = Math.floor(((col + 1) / 9) * 64);
            const y = Math.floor((row / 8) * 36);
            const i1 = (y * 64 + x1) * 4;
            const i2 = (y * 64 + x2) * 4;
            const l1 = 0.299 * endData[i1] + 0.587 * endData[i1 + 1] + 0.114 * endData[i1 + 2];
            const l2 = 0.299 * endData[i2] + 0.587 * endData[i2 + 1] + 0.114 * endData[i2 + 2];
            dHashEnd += l1 > l2 ? '1' : '0';
          }
        }
      } catch {
        canvasCaptureError = true;
      }
    }

    let deltaSum = 0;
    for (let i = 0; i < startData.length; i += 4) {
      deltaSum +=
        Math.abs(startData[i] - endData[i]) +
        Math.abs(startData[i + 1] - endData[i + 1]) +
        Math.abs(startData[i + 2] - endData[i + 2]);
    }
    const meanPixelDelta = Math.round((deltaSum / (pixels * 3)) * 100) / 100;
    const paintedFrames = Math.max(0, endQuality - startQuality);

    const src = el.srcObject;
    const vTracks = src instanceof MediaStream ? src.getVideoTracks() : [];
    const streamTrackId = vTracks.length > 0 ? vTracks[0].id : null;

    const endPill = document.querySelector('[data-testid="video-freshness-pill"]');
    const endTile = el.closest('.video-tile');
    const endHeaderEl = endTile ? endTile.querySelector('.video-header') : null;
    const endHeaderText = endHeaderEl && endHeaderEl.textContent ? endHeaderEl.textContent.trim() : headerText;
    const endFreshnessPillText = endPill && endPill.textContent ? endPill.textContent.trim() : '';
    const endFreshnessState = (endPill && endPill.getAttribute('data-freshness')) || 'unknown';

    return {
      enabled: true,
      videoWidth: el.videoWidth,
      videoHeight: el.videoHeight,
      paintedFrames,
      effectiveFps: Math.round((paintedFrames / (ms / 1000)) * 10) / 10,
      meanPixelDelta,
      dHashStart,
      dHashEnd,
      meanRgbStart,
      meanRgbEnd,
      streamTrackId,
      streamUrlAttr: el.getAttribute('data-stream-url'),
      headerText: endHeaderText,
      freshnessPillText: endFreshnessPillText,
      freshnessState: endFreshnessState,
      canvasCaptureError,
    };
  }, durationMs);
}

function rgbDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function hammingDistance(a: string, b: string): number {
  if (!a || !b || a.length !== b.length) return 0;
  let dist = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) dist += 1;
  }
  return dist;
}

export async function runVideoProbes(page: Page, ctx: ProbeContext): Promise<void> {
  // Ensure video is enabled for drone-1 and drone-2
  await fetchControlOk(`${ctx.apiUrl}/api/control/video`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  });

  await page.click('[data-testid="device-row-drone-1"]');
  await waitForCondition(async () => {
    const state = await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness');
    return state === 'live';
  }, 10_000, 300);

  // INV-VID-LIVE-MOTION
  const sample1 = await sampleVideoPerception(page, 2200);
  if (
    !sample1.enabled ||
    sample1.canvasCaptureError ||
    sample1.videoWidth === 0 ||
    sample1.paintedFrames < 8 ||
    sample1.meanPixelDelta <= 0.5 ||
    sample1.freshnessState !== 'live'
  ) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'vid-live-motion');
    ctx.recordCheck(false, {
      invariantId: 'INV-VID-LIVE-MOTION',
      level: 2,
      category: 'Video and media',
      requirementIds: ['FR-3.1', 'FR-3.2'],
      summary: 'Healthy video feed failed live motion, canvas capture, or Live freshness assertion',
      expected: 'enabled=true, canvasCaptureError=false, width>0, paintedFrames>=8, meanPixelDelta>0.5, freshness=live',
      observed: `enabled=${sample1.enabled}, captureErr=${sample1.canvasCaptureError}, size=${sample1.videoWidth}x${sample1.videoHeight}, frames=${sample1.paintedFrames}, pixelDelta=${sample1.meanPixelDelta}, freshness=${sample1.freshnessState} ("${sample1.freshnessPillText}")`,
      reproSteps: ['Start all drone video feeds', 'Select Drone 1', 'Sample WebRTC frame delta over 2.2s'],
      screenshotPath: shot,
      evidence: { sample1 },
    });
  } else {
    ctx.recordCheck(true);
  }

  // INV-VID-DRONE-SWITCH
  const hasDrone2 = (await page.locator('[data-testid="device-row-drone-2"]').count()) > 0;
  if (hasDrone2) {
    await page.click('[data-testid="device-row-drone-2"]');
    const prevTrackId = sample1.streamTrackId;
    await waitForCondition(async () => {
      return page.evaluate((oldTrackId) => {
        const pill = document.querySelector('[data-testid="video-freshness-pill"]');
        const header = document.querySelector('.video-tile .video-header')?.textContent ?? '';
        const el = document.querySelector('[data-testid="video-player"]');
        if (!(el instanceof HTMLVideoElement)) return false;
        const src = el.srcObject;
        const tracks = src instanceof MediaStream ? src.getVideoTracks() : [];
        const curTrackId = tracks.length > 0 ? tracks[0].id : null;
        const trackSwitched = !oldTrackId || (curTrackId !== null && curTrackId !== oldTrackId);
        return (
          header.toLowerCase().includes('drone 2') &&
          pill?.getAttribute('data-freshness') === 'live' &&
          el.videoWidth > 0 &&
          trackSwitched
        );
      }, prevTrackId);
    }, 10_000, 300);

    const sample2 = await sampleVideoPerception(page, 1200);
    const headerSwitched = sample2.headerText.toLowerCase().includes('drone 2');
    const urlChanged =
      sample1.streamUrlAttr !== null &&
      sample2.streamUrlAttr !== null &&
      sample1.streamUrlAttr !== sample2.streamUrlAttr;
    const trackChanged =
      sample1.streamTrackId !== null &&
      sample2.streamTrackId !== null &&
      sample1.streamTrackId !== sample2.streamTrackId;
    const hamming = hammingDistance(sample1.dHashEnd, sample2.dHashEnd);
    const chromaDelta = rgbDistance(sample1.meanRgbEnd, sample2.meanRgbEnd);
    const hasValidHashes = sample1.dHashEnd.length === 64 && sample2.dHashEnd.length === 64;
    const perceptuallyDifferent = hasValidHashes && (hamming >= 4 || chromaDelta > 3.0);

    if (
      !headerSwitched ||
      !sample2.enabled ||
      sample2.videoWidth === 0 ||
      sample2.canvasCaptureError ||
      !(trackChanged || urlChanged) ||
      !perceptuallyDifferent
    ) {
      const shot = await safeScreenshot(page, ctx.reportDir, 'vid-drone-switch-stuck');
      ctx.recordCheck(false, {
        invariantId: 'INV-VID-DRONE-SWITCH',
        level: 2,
        category: 'Video and media',
        requirementIds: ['FR-3.1', 'FR-3.2'],
        summary: 'Switching from Drone 1 to Drone 2 retained stale stream or identical frame signature',
        expected: 'Header shows Drone 2, track/URL switches, AND perceptual delta (dHash Hamming>=4 or RGB delta>3.0)',
        observed: `header="${sample2.headerText}", captureErr=${sample2.canvasCaptureError}, urlChanged=${urlChanged}, trackChanged=${trackChanged}, hamming=${hamming}, chromaDelta=${chromaDelta.toFixed(1)}, url1=${sample1.streamUrlAttr}, url2=${sample2.streamUrlAttr}`,
        reproSteps: ['Select Drone 1 and verify stream', 'Click Drone 2', 'Compare header, track/URL, 64-bit dHash, and RGB signature'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }
  }

  // INV-VID-FREEZE-HONESTY
  await page.click('[data-testid="device-row-drone-1"]');
  await waitForCondition(async () => {
    const state = await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness');
    const header = (await page.locator('.video-tile .video-header').textContent().catch(() => '')) ?? '';
    const w = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="video-player"]');
      return el instanceof HTMLVideoElement ? el.videoWidth : 0;
    });
    return header.toLowerCase().includes('drone 1') && w > 0 && state === 'live';
  }, 12_000, 300);

  await ctx.withExpectedFault('video-fault', async () => {
    await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'video-freeze', deviceId: 'drone-1', seconds: 10 }),
    });
    await page.waitForTimeout(2800);
    const frozenSample = await sampleVideoPerception(page, 1200);
    const claimedLive = frozenSample.freshnessState === 'live' || /^live\b/i.test(frozenSample.freshnessPillText);

    if (
      !frozenSample.enabled ||
      frozenSample.videoWidth === 0 ||
      frozenSample.canvasCaptureError ||
      frozenSample.freshnessState === 'unknown' ||
      (frozenSample.paintedFrames > 2 && frozenSample.meanPixelDelta > 0.5) ||
      (claimedLive && (frozenSample.paintedFrames <= 2 || frozenSample.meanPixelDelta <= 0.5))
    ) {
      const shot = await safeScreenshot(page, ctx.reportDir, 'vid-frozen-looks-live');
      ctx.recordCheck(false, {
        invariantId: 'INV-VID-FREEZE-HONESTY',
        level: 2,
        category: 'Video and media',
        requirementIds: ['NFR-8.1', 'FR-3.1'],
        summary: 'Video freeze probe failed: player crashed, fault did not freeze stream, or frozen feed claimed Live',
        expected: 'Player stays mounted (width>0), fault freezes frames (paintedFrames<=1), and freshness pill leaves Live',
        observed: `enabled=${frozenSample.enabled}, width=${frozenSample.videoWidth}, paintedFrames=${frozenSample.paintedFrames}, meanPixelDelta=${frozenSample.meanPixelDelta}, freshness=${frozenSample.freshnessState} ("${frozenSample.freshnessPillText}")`,
        reproSteps: [
          'Inject video-freeze fault on drone-1 for 10s',
          'Wait 2.8s and sample pixel delta over 1.2s',
          'Inspect [data-testid="video-freshness-pill"]',
        ],
        screenshotPath: shot,
        evidence: { frozenSample },
      });
    } else {
      ctx.recordCheck(true);
    }

    await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, { method: 'DELETE' });
    const freezeRecovered = await waitForCondition(async () => {
      const state = await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness');
      return state === 'live';
    }, 15_000, 300);
    if (!freezeRecovered) {
      const shot = await safeScreenshot(page, ctx.reportDir, 'vid-freeze-recovery');
      ctx.recordCheck(false, {
        invariantId: 'INV-VID-FREEZE-HONESTY',
        level: 2,
        category: 'Video and media',
        requirementIds: ['NFR-8.1', 'FR-3.1'],
        summary: 'Video feed did not recover to Live within 15s after clearing video-freeze fault',
        expected: 'freshnessState=live within 15s',
        observed: (await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness')) ?? 'missing',
        reproSteps: ['Clear video-freeze fault', 'Poll video freshness pill up to 15s'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // video-stutter probe
    await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'video-stutter', deviceId: 'drone-1', seconds: 14 }),
    });
    const stutterLeftLive = await waitForCondition(async () => {
      const state = await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness');
      return state === 'delayed' || state === 'stale';
    }, 13_000, 350);
    const stutterState = (await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness')) ?? 'unknown';
    if (!stutterLeftLive) {
      const shot = await safeScreenshot(page, ctx.reportDir, 'vid-stutter-looks-live');
      ctx.recordCheck(false, {
        invariantId: 'INV-VID-STUTTER-HONESTY',
        level: 2,
        category: 'Video and media',
        requirementIds: ['NFR-8.1', 'FR-3.1'],
        summary: 'Stuttering video stream stayed Live instead of degrading to Delayed/Stale',
        expected: 'delayed or stale',
        observed: stutterState,
        reproSteps: ['Inject video-stutter fault on drone-1 for 14s', 'Inspect [data-testid="video-freshness-pill"]'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }
    await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, { method: 'DELETE' });
    const stutterRecovered = await waitForCondition(async () => {
      const state = await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness');
      return state === 'live';
    }, 15_000, 300);
    if (!stutterRecovered) {
      const shot = await safeScreenshot(page, ctx.reportDir, 'vid-stutter-recovery');
      ctx.recordCheck(false, {
        invariantId: 'INV-VID-STUTTER-HONESTY',
        level: 2,
        category: 'Video and media',
        requirementIds: ['NFR-8.1', 'FR-3.1'],
        summary: 'Video feed did not recover to Live within 15s after clearing video-stutter fault',
        expected: 'live',
        observed: (await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness')) ?? 'missing',
        reproSteps: ['Clear video-stutter fault', 'Poll video freshness pill up to 15s'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // video-degrade probe
    await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'video-degrade', deviceId: 'drone-1', seconds: 22 }),
    });
    const degradeHit = await waitForCondition(async () => {
      const state = await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness');
      const width = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="video-player"]');
        return el instanceof HTMLVideoElement ? el.videoWidth : 0;
      });
      return width > 0 && width <= 360 && (state === 'delayed' || state === 'stale');
    }, 22_000, 350);
    const degradeSample = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="video-player"]');
      const pill = document.querySelector('[data-testid="video-freshness-pill"]');
      return {
        width: el instanceof HTMLVideoElement ? el.videoWidth : 0,
        height: el instanceof HTMLVideoElement ? el.videoHeight : 0,
        state: pill?.getAttribute('data-freshness') ?? 'unknown',
      };
    });
    if (!degradeHit) {
      const shot = await safeScreenshot(page, ctx.reportDir, 'vid-degrade-looks-live');
      ctx.recordCheck(false, {
        invariantId: 'INV-VID-DEGRADE-HONESTY',
        level: 2,
        category: 'Video and media',
        requirementIds: ['NFR-8.1', 'FR-3.1'],
        summary: 'Degraded low-resolution stream stayed Live or did not report reduced resolution',
        expected: 'width <= 360 AND freshness in [delayed, stale]',
        observed: `${degradeSample.width}x${degradeSample.height}, freshness=${degradeSample.state}`,
        reproSteps: ['Inject video-degrade fault on drone-1 for 22s', 'Inspect video dimensions and freshness pill'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }
    await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, { method: 'DELETE' });
    const degradeRecovered = await waitForCondition(async () => {
      const state = await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness');
      return state === 'live';
    }, 25_000, 300);
    if (!degradeRecovered) {
      const shot = await safeScreenshot(page, ctx.reportDir, 'vid-degrade-recovery');
      ctx.recordCheck(false, {
        invariantId: 'INV-VID-DEGRADE-HONESTY',
        level: 2,
        category: 'Video and media',
        requirementIds: ['NFR-8.1', 'FR-3.1'],
        summary: 'Video feed did not recover to Live within 25s after clearing video-degrade fault',
        expected: 'live',
        observed: (await page.locator('[data-testid="video-freshness-pill"]').getAttribute('data-freshness')) ?? 'missing',
        reproSteps: ['Clear video-degrade fault', 'Poll video freshness pill up to 25s'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }
  });
}
