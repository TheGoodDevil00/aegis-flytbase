import type { Page } from 'playwright';
import { safeScreenshot, type ProbeContext } from '../types.js';
import { waitForCondition } from './video-probe.js';

async function fetchControlOk(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Control API ${init?.method ?? 'GET'} ${url} failed with HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  return res;
}

export async function assertDroneTelemetryBinding(page: Page, ctx: ProbeContext): Promise<void> {
  // Command drone-1 takeoff while drone-2 remains on standby
  await fetchControlOk(`${ctx.apiUrl}/api/control/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'drone-1', type: 'takeoff' }),
  });

  const airborne = await waitForCondition(async () => {
    const res = await fetch(`${ctx.apiUrl}/api/control/state`);
    if (!res.ok) return false;
    const json = (await res.json()) as { drones?: Record<string, { height?: number }> };
    return (json.drones?.['drone-1']?.height ?? 0) >= 12;
  }, 20_000, 500);

  if (!airborne) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-takeoff-failed');
    ctx.recordCheck(false, {
      invariantId: 'INV-TELEM-DEVICE-BINDING',
      level: 2,
      category: 'Telemetry',
      requirementIds: ['FR-3.1', 'FR-3.2'],
      summary: 'Drone 1 failed to reach airborne altitude >= 12m after takeoff command',
      expected: 'drone-1 height >= 12m within 20s',
      observed: 'airborne=false',
      reproSteps: ['POST /api/control/command takeoff for drone-1', 'Poll /api/control/state for 20s'],
      screenshotPath: shot,
    });
    return;
  }

  await page.click('[data-testid="device-row-drone-1"]');
  await waitForCondition(async () => {
    const t = (await page.locator('[data-testid="telemetry-alt-rlt"]').textContent()) ?? '';
    const v = parseFloat(t);
    return Number.isFinite(v) && v >= 8;
  }, 6_000, 250);

  const alt1Text = (await page.locator('[data-testid="telemetry-alt-rlt"]').textContent()) ?? '';
  const alt1 = parseFloat(alt1Text);

  const hasDrone2 = (await page.locator('[data-testid="device-row-drone-2"]').count()) > 0;
  if (hasDrone2) {
    await page.click('[data-testid="device-row-drone-2"]');
    await page.waitForTimeout(1400);
    const alt2Text = (await page.locator('[data-testid="telemetry-alt-rlt"]').textContent()) ?? '';
    const status2Text = ((await page.locator('[data-testid="status-flight"]').textContent()) ?? '').trim().toLowerCase();
    const alt2 = parseFloat(alt2Text);

    const bleedDetected = (Number.isFinite(alt2) && alt2 > 2) || status2Text !== 'standby';
    if (bleedDetected || !Number.isFinite(alt1) || alt1 < 8) {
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
  } else if (!Number.isFinite(alt1) || alt1 < 8) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-single-drone-alt');
    ctx.recordCheck(false, {
      invariantId: 'INV-TELEM-DEVICE-BINDING',
      level: 2,
      category: 'Telemetry',
      requirementIds: ['FR-3.1', 'FR-3.2'],
      summary: 'Airborne drone altitude failed to reflect takeoff in UI',
      expected: 'Drone 1 shows airborne altitude >= 8m',
      observed: `drone-1 alt="${alt1Text}"`,
      reproSteps: ['Command drone-1 takeoff', 'Select drone-1 and inspect altitude'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }
}

export async function assertDynamicTelemetrySchema(page: Page, ctx: ProbeContext): Promise<void> {
  await fetchControlOk(`${ctx.apiUrl}/api/control/custom-telemetry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'drone-1',
      attribute: 'gas_sensor',
      fields: { h2s_ppm: 14.2, plume_alert: true },
    }),
  });

  await page.click('[data-testid="device-row-drone-1"]');
  const rendered = await waitForCondition(async () => {
    const t = ((await page.locator('[data-testid="dynamic-telemetry-section"]').textContent()) ?? '').toLowerCase();
    return (t.includes('gas') || t.includes('h2s')) && t.includes('14.2') && (t.includes('true') || t.includes('yes'));
  }, 6_000, 250);
  const sectionText = (await page.locator('[data-testid="dynamic-telemetry-section"]').textContent()) ?? '';

  if (!rendered) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-dynamic-missing');
    ctx.recordCheck(false, {
      invariantId: 'INV-TELEM-DYNAMIC-SCHEMA',
      level: 2,
      category: 'Telemetry',
      requirementIds: ['FR-3.3'],
      summary: 'Dynamic custom telemetry attribute failed to render label, number, and boolean in UI',
      expected: 'Extended fields section displays gas/h2s label, numeric value 14.2, and boolean true/yes',
      observed: sectionText.slice(0, 240),
      reproSteps: [
        'POST /api/control/custom-telemetry for drone-1 gas_sensor.{h2s_ppm: 14.2, plume_alert: true}',
        'Inspect [data-testid="dynamic-telemetry-section"]',
      ],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  await fetchControlOk(`${ctx.apiUrl}/api/control/custom-telemetry?deviceId=drone-1`, { method: 'DELETE' });
}

export async function assertTelemetryDelayAndOfflineFreshness(page: Page, ctx: ProbeContext): Promise<void> {
  await page.click('[data-testid="device-row-drone-1"]');

  // Delay fault
  await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'socket-delay', value: 2200 }),
  });
  const delayedHit = await waitForCondition(async () => {
    const s = (await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness')) ?? '';
    return s === 'delayed' || s === 'stale';
  }, 6_000, 300);
  const delayedState = (await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness')) ?? '';
  if (!delayedHit) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-delay-looks-live');
    ctx.recordCheck(false, {
      invariantId: 'INV-FRESH-NO-FALSE-LIVE',
      level: 2,
      category: 'Freshness',
      requirementIds: ['NFR-8.1'],
      summary: 'Telemetry stayed Live despite 2.2s socket delay fault',
      expected: 'delayed or stale',
      observed: delayedState || 'missing',
      reproSteps: ['Inject socket-delay 2200ms', 'Inspect [data-testid="telemetry-freshness-pill"]'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }
  await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, { method: 'DELETE' });

  // Verify recovery back to live after delay fault
  const delayRecovered = await waitForCondition(async () => {
    const s = await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness');
    return s === 'live';
  }, 8_000, 300);
  if (!delayRecovered) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-delay-no-recovery');
    const afterState = (await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness')) ?? '';
    ctx.recordCheck(false, {
      invariantId: 'INV-FRESH-NO-FALSE-LIVE',
      level: 2,
      category: 'Freshness',
      requirementIds: ['NFR-8.1'],
      summary: 'Telemetry failed to recover back to Live after clearing socket-delay fault',
      expected: 'live',
      observed: afterState || 'missing',
      reproSteps: ['Clear socket-delay fault', 'Wait up to 8s for [data-testid="telemetry-freshness-pill"] to return to live'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  // Offline fault
  await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'sim-offline', seconds: 12 }),
  });
  const offlineHit = await waitForCondition(async () => {
    const s = (await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness')) ?? '';
    return s === 'stale' || s === 'disconnected';
  }, 12_000, 300);
  const offlineState = (await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness')) ?? '';
  if (!offlineHit) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-offline-looks-live');
    ctx.recordCheck(false, {
      invariantId: 'INV-FRESH-NO-FALSE-LIVE',
      level: 2,
      category: 'Freshness',
      requirementIds: ['NFR-8.1'],
      summary: 'Telemetry did not degrade to stale/disconnected during sim-offline fault',
      expected: 'stale or disconnected',
      observed: offlineState || 'missing',
      reproSteps: ['Inject sim-offline 8s', 'Inspect [data-testid="telemetry-freshness-pill"]'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  await fetchControlOk(`${ctx.apiUrl}/api/control/fault`, { method: 'DELETE' });
  const recovered = await waitForCondition(async () => {
    const s = await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness');
    return s === 'live';
  }, 8_000, 300);
  if (!recovered) {
    const shot = await safeScreenshot(page, ctx.reportDir, 'telemetry-offline-recovery');
    ctx.recordCheck(false, {
      invariantId: 'INV-FRESH-NO-FALSE-LIVE',
      level: 2,
      category: 'Freshness',
      requirementIds: ['NFR-8.1'],
      summary: 'Telemetry failed to recover to Live within 8s after clearing sim-offline fault',
      expected: 'live',
      observed: (await page.locator('[data-testid="telemetry-freshness-pill"]').getAttribute('data-freshness')) ?? 'missing',
      reproSteps: ['Clear sim-offline fault', 'Poll telemetry freshness pill for 8s'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  // Land drone-1 cleanly at end of telemetry probe
  await fetchControlOk(`${ctx.apiUrl}/api/control/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'drone-1', type: 'land' }),
  });
}
