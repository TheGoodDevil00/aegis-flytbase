import type { Page } from 'playwright';
import { safeScreenshot, type ProbeContext } from '../types.js';

export async function assertDroneTelemetryBinding(page: Page, ctx: ProbeContext): Promise<void> {
  // Command drone-1 takeoff while drone-2 remains on standby
  await fetch(`${ctx.apiUrl}/api/control/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'drone-1', type: 'takeoff' }),
  });

  const deadline = Date.now() + 20_000;
  let airborne = false;
  while (Date.now() < deadline) {
    const res = await fetch(`${ctx.apiUrl}/api/control/state`).then((r) => r.json()).catch(() => null);
    if (res?.drones?.['drone-1']?.height >= 12) {
      airborne = true;
      break;
    }
    await page.waitForTimeout(600);
  }

  await page.click('[data-testid="device-row-drone-1"]');
  await page.waitForTimeout(800);
  const alt1Text = (await page.locator('[data-testid="telemetry-alt-rlt"]').textContent()) ?? '';
  const alt1 = parseFloat(alt1Text);

  const hasDrone2 = (await page.locator('[data-testid="device-row-drone-2"]').count()) > 0;
  if (hasDrone2) {
    await page.click('[data-testid="device-row-drone-2"]');
    await page.waitForTimeout(1400);
    const alt2Text = (await page.locator('[data-testid="telemetry-alt-rlt"]').textContent()) ?? '';
    const status2Text = ((await page.locator('[data-testid="status-flight"]').textContent()) ?? '').trim();
    const alt2 = parseFloat(alt2Text);

    const bleedDetected = airborne && ((Number.isFinite(alt2) && alt2 > 2) || status2Text !== 'standby');
    if (bleedDetected || (airborne && (!Number.isFinite(alt1) || alt1 < 8))) {
      const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-device-bleed');
      ctx.recordCheck(false, {
        invariantId: 'INV-TELEM-DEVICE-BINDING',
        level: 2,
        category: 'Telemetry',
        requirementIds: ['FR-3.1', 'FR-3.2'],
        summary: 'Cross-drone telemetry bleed or stale closure observed on device switch',
        expected: 'Drone 1 shows airborne altitude >= 8m; switching to Drone 2 shows 0.0 m and standby',
        observed: `drone-1 alt="${alt1Text}", drone-2 alt="${alt2Text}", drone-2 status="${status2Text}"`,
        reproSteps: [
          'Command drone-1 takeoff and leave drone-2 on standby',
          'Select drone-1 and verify altitude >= 8m',
          'Switch to drone-2 and assert altitude remains ~0m and status standby',
        ],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }
  }
}

export async function assertDynamicTelemetrySchema(page: Page, ctx: ProbeContext): Promise<void> {
  await fetch(`${ctx.apiUrl}/api/control/custom-telemetry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'drone-1',
      attribute: 'gas_sensor',
      fields: { h2s_ppm: 14.2, plume_alert: true },
    }),
  });

  await page.click('[data-testid="device-row-drone-1"]').catch(() => undefined);
  await page.waitForTimeout(2500);
  const sectionText = (await page.locator('[data-testid="dynamic-telemetry-section"]').textContent()) ?? '';

  if (!sectionText.includes('14.2')) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-dynamic-missing');
    ctx.recordCheck(false, {
      invariantId: 'INV-TELEM-DYNAMIC-SCHEMA',
      level: 2,
      category: 'Telemetry',
      requirementIds: ['FR-3.3'],
      summary: 'Dynamic custom telemetry attribute failed to render in UI',
      expected: 'Extended fields section displays injected gas_sensor value 14.2',
      observed: sectionText.slice(0, 200),
      reproSteps: [
        'POST /api/control/custom-telemetry for drone-1 gas_sensor.h2s_ppm=14.2',
        'Wait 2.5s and inspect [data-testid="dynamic-telemetry-section"]',
      ],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  await fetch(`${ctx.apiUrl}/api/control/custom-telemetry?deviceId=drone-1`, { method: 'DELETE' }).catch(() => undefined);
}

export async function assertTelemetryDelayAndOfflineFreshness(page: Page, ctx: ProbeContext): Promise<void> {
  await page.click('[data-testid="device-row-drone-1"]').catch(() => undefined);

  // Delay fault
  await fetch(`${ctx.apiUrl}/api/control/fault`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'socket-delay', value: 2200 }),
  });
  await page.waitForTimeout(3000);
  const delayedState = (await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness')) ?? '';
  if (delayedState !== 'delayed' && delayedState !== 'stale') {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-delay-looks-live');
    ctx.recordCheck(false, {
      invariantId: 'INV-FRESH-NO-FALSE-LIVE',
      level: 2,
      category: 'Freshness',
      requirementIds: ['NFR-8.1'],
      summary: 'Telemetry stayed Live despite 2.2s socket delay fault',
      expected: 'delayed or stale',
      observed: delayedState,
      reproSteps: ['Inject socket-delay 2200ms', 'Wait 3s', 'Inspect [data-testid="telemetry-freshness-pill"]'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }
  await fetch(`${ctx.apiUrl}/api/control/fault`, { method: 'DELETE' }).catch(() => undefined);

  // Offline fault
  await fetch(`${ctx.apiUrl}/api/control/fault`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'sim-offline', seconds: 8 }),
  });
  await page.waitForTimeout(6000);
  const offlineState = (await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness')) ?? '';
  if (offlineState === 'live') {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-offline-looks-live');
    ctx.recordCheck(false, {
      invariantId: 'INV-FRESH-NO-FALSE-LIVE',
      level: 2,
      category: 'Freshness',
      requirementIds: ['NFR-8.1'],
      summary: 'Telemetry stayed Live during sim-offline fault',
      expected: 'stale or disconnected',
      observed: offlineState,
      reproSteps: ['Inject sim-offline 8s', 'Wait 6s', 'Inspect [data-testid="telemetry-freshness-pill"]'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }
  await fetch(`${ctx.apiUrl}/api/control/fault`, { method: 'DELETE' }).catch(() => undefined);
  await page.waitForTimeout(2000);
}
