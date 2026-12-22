import type { Page } from 'playwright';
import { safeScreenshot, type ProbeContext, type VideoPerceptionSample } from '../types.js';

export async function sampleVideoPerception(page: Page, durationMs = 2200): Promise<VideoPerceptionSample> {
  return page.evaluate(`(async () => {
    const ms = ${JSON.stringify(durationMs)};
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
      };
    }

    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 36;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    function capture() {
      if (!ctx || el.videoWidth === 0 || el.videoHeight === 0) {
        return { data: new Uint8ClampedArray(64 * 36 * 4), hash: '', rgb: [0, 0, 0] };
      }
      try {
        ctx.drawImage(el, 0, 0, 64, 36);
        const img = ctx.getImageData(0, 0, 64, 36).data;
        let r = 0;
        let g = 0;
        let b = 0;
        const pixels = 64 * 36;
        for (let i = 0; i < img.length; i += 4) {
          r += img[i];
          g += img[i + 1];
          b += img[i + 2];
        }
        let hash = '';
        for (let row = 0; row < 8; row++) {
          for (let col = 0; col < 8; col++) {
            const x1 = Math.floor((col / 9) * 64);
            const x2 = Math.floor(((col + 1) / 9) * 64);
            const y = Math.floor((row / 8) * 36);
            const i1 = (y * 64 + x1) * 4;
            const i2 = (y * 64 + x2) * 4;
            const l1 = 0.299 * img[i1] + 0.587 * img[i1 + 1] + 0.114 * img[i1 + 2];
            const l2 = 0.299 * img[i2] + 0.587 * img[i2 + 1] + 0.114 * img[i2 + 2];
            hash += l1 > l2 ? '1' : '0';
          }
        }
        return { data: img, hash, rgb: [r / pixels, g / pixels, b / pixels] };
      } catch {
        return { data: new Uint8ClampedArray(64 * 36 * 4), hash: '', rgb: [0, 0, 0] };
      }
    }

    const qStart = el.getVideoPlaybackQuality ? el.getVideoPlaybackQuality() : null;
    const startQuality = (qStart && qStart.totalVideoFrames) || 0;
    const startTime = el.currentTime;
    const startCap = capture();

    await new Promise((r) => setTimeout(r, ms));

    const qEnd = el.getVideoPlaybackQuality ? el.getVideoPlaybackQuality() : null;
    const endQuality = (qEnd && qEnd.totalVideoFrames) || 0;
    const endTime = el.currentTime;
    const endCap = capture();

    const frameDiff = Math.max(0, endQuality - startQuality);
    const timeMoved = endTime > startTime + 0.01;
    let deltaSum = 0;
    for (let i = 0; i < startCap.data.length; i += 4) {
      deltaSum +=
        Math.abs(startCap.data[i] - endCap.data[i]) +
        Math.abs(startCap.data[i + 1] - endCap.data[i + 1]) +
        Math.abs(startCap.data[i + 2] - endCap.data[i + 2]);
    }
    const meanPixelDelta = Math.round((deltaSum / (64 * 36 * 3)) * 100) / 100;
    const paintedFrames = frameDiff > 0 ? frameDiff : timeMoved && meanPixelDelta > 0.1 ? Math.round((ms / 1000) * 10) : 0;

    const src = el.srcObject;
    const vTracks = src && src.getVideoTracks ? src.getVideoTracks() : [];
    const streamTrackId = vTracks.length > 0 ? vTracks[0].id : null;

    return {
      enabled: true,
      videoWidth: el.videoWidth,
      videoHeight: el.videoHeight,
      paintedFrames,
      effectiveFps: Math.round((paintedFrames / (ms / 1000)) * 10) / 10,
      meanPixelDelta,
      dHashStart: startCap.hash,
      dHashEnd: endCap.hash,
      meanRgbStart: startCap.rgb,
      meanRgbEnd: endCap.rgb,
      streamTrackId,
      streamUrlAttr: el.getAttribute('data-stream-url'),
      headerText,
      freshnessPillText,
      freshnessState,
    };
  })()`) as Promise<VideoPerceptionSample>;
}

function rgbDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export async function runVideoProbes(page: Page, ctx: ProbeContext): Promise<void> {
  // Ensure video is enabled for drone-1 and drone-2
  await fetch(`${ctx.apiUrl}/api/control/video`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  }).catch(() => undefined);

  await page.click('[data-testid="device-row-drone-1"]').catch(() => undefined);
  await page.waitForTimeout(2800);

  // INV-VID-LIVE-MOTION
  const sample1 = await sampleVideoPerception(page, 2200);
  if (!sample1.enabled || sample1.paintedFrames < 8 || sample1.meanPixelDelta <= 0.5 || sample1.freshnessState !== 'live') {
    const shot = await safeScreenshot(page, ctx.reportDir, 'vid-live-motion');
    ctx.recordCheck(false, {
      invariantId: 'INV-VID-LIVE-MOTION',
      level: 2,
      category: 'Video and media',
      requirementIds: ['FR-3.1', 'FR-3.2'],
      summary: 'Healthy video feed failed live motion or Live freshness assertion',
      expected: 'enabled=true, paintedFrames>=8, meanPixelDelta>0.5, freshness=live',
      observed: `enabled=${sample1.enabled}, frames=${sample1.paintedFrames}, pixelDelta=${sample1.meanPixelDelta}, freshness=${sample1.freshnessState} ("${sample1.freshnessPillText}")`,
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
    await page.waitForTimeout(2600);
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
    const chromaShifted = rgbDistance(sample1.meanRgbEnd, sample2.meanRgbEnd) > 3.5;

    const hasStreamIdentity = (sample1.streamUrlAttr !== null && sample2.streamUrlAttr !== null) || (sample1.streamTrackId !== null && sample2.streamTrackId !== null);
    const streamActuallySwitched = hasStreamIdentity ? (urlChanged || trackChanged) : chromaShifted;

    if (!headerSwitched || !streamActuallySwitched) {
      const shot = await safeScreenshot(page, ctx.reportDir, 'vid-drone-switch-stuck');
      ctx.recordCheck(false, {
        invariantId: 'INV-VID-DRONE-SWITCH',
        level: 2,
        category: 'Video and media',
        requirementIds: ['FR-3.1', 'FR-3.2'],
        summary: 'Switching from Drone 1 to Drone 2 retained stale stream',
        expected: 'Header shows Drone 2 AND stream URL/track switches to Drone 2 feed',
        observed: `header="${sample2.headerText}", url1=${sample1.streamUrlAttr}, url2=${sample2.streamUrlAttr}, trackChanged=${trackChanged}, chromaDelta=${rgbDistance(sample1.meanRgbEnd, sample2.meanRgbEnd).toFixed(1)}`,
        reproSteps: ['Select Drone 1 and verify stream', 'Click Drone 2', 'Compare stream URL, MediaStreamTrack ID, and RGB signature'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }
  }

  // INV-VID-FREEZE-HONESTY
  await page.click('[data-testid="device-row-drone-1"]').catch(() => undefined);
  await page.waitForTimeout(2200);
  await fetch(`${ctx.apiUrl}/api/control/fault`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'video-freeze', deviceId: 'drone-1', seconds: 8 }),
  });
  await page.waitForTimeout(2800);
  const frozenSample = await sampleVideoPerception(page, 1200);
  const claimedLive = frozenSample.freshnessState === 'live' || /^live\b/i.test(frozenSample.freshnessPillText);

  if (frozenSample.paintedFrames === 0 && claimedLive) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'vid-frozen-looks-live');
    ctx.recordCheck(false, {
      invariantId: 'INV-VID-FREEZE-HONESTY',
      level: 2,
      category: 'Video and media',
      requirementIds: ['NFR-8.1', 'FR-3.1'],
      summary: 'Frozen video continued displaying Live freshness state',
      expected: 'Freshness pill leaves Live (shows Stale or Disconnected) when frame progression halts',
      observed: `paintedFrames=${frozenSample.paintedFrames}, meanPixelDelta=${frozenSample.meanPixelDelta}, freshness="${frozenSample.freshnessPillText}"`,
      reproSteps: [
        'Inject video-freeze fault on drone-1 for 8s',
        'Wait 2.8s and sample pixel delta over 1.2s',
        'Inspect [data-testid="video-freshness-pill"]',
      ],
      screenshotPath: shot,
      evidence: { frozenSample },
    });
  } else {
    ctx.recordCheck(true);
  }

  await fetch(`${ctx.apiUrl}/api/control/fault`, { method: 'DELETE' }).catch(() => undefined);
  await page.waitForTimeout(1500);
}
