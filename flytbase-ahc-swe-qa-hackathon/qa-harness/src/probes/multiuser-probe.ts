import type { Browser, Page } from 'playwright';
import { safeScreenshot, type ProbeContext } from '../types.js';
import { assertDroneFovRendered, assertEntityGeospatialTruth, listMapEntities, waitForCesiumSettled } from './cesium-probe.js';
import {
  assertDroneTelemetryBinding,
  assertDynamicTelemetrySchema,
  assertTelemetryDelayAndOfflineFreshness,
} from './telemetry-probe.js';
import { runVideoProbes } from './video-probe.js';

async function dismissSitrepIfOpen(page: Page): Promise<void> {
  const modal = page.locator('[data-testid="sitrep-modal"]');
  const visible = await modal.isVisible().catch(() => false);
  if (visible) {
    await modal.locator('button:has-text("Enter situation room")').click().catch(() => undefined);
    await modal.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => undefined);
  }
}

export async function runMultiUserAndRoomProbes(browser: Browser, ctx: ProbeContext): Promise<{ ownerPage: Page; incidentId: string }> {
  const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const fireContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const medicContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const lateContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const outsiderContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });

  const ownerPage = await ownerContext.newPage();
  const firePage = await fireContext.newPage();
  const medicPage = await medicContext.newPage();
  const latePage = await lateContext.newPage();

  // 1. Wait for drones to load before starting incident so assignedDroneIds is populated!
  await ownerPage.goto(ctx.appUrl, { waitUntil: 'domcontentloaded' });
  await ownerPage.waitForSelector('[data-testid="device-row-drone-1"]', { timeout: 15_000 });
  await ownerPage.waitForSelector('[data-testid="start-incident-btn"]');
  await ownerPage.click('[data-testid="start-incident-btn"]');
  await ownerPage.fill('[data-testid="incident-title-input"]', 'Warehouse 4 Chemical Fire');
  await ownerPage.click('[data-testid="incident-create-submit"]');
  await ownerPage.waitForURL(/\/incidents\/inc-/);
  await ownerPage.waitForSelector('[data-testid="dynamic-telemetry-section"]', { timeout: 15_000 });
  await ownerPage.waitForTimeout(300);
  await dismissSitrepIfOpen(ownerPage);
  await waitForCesiumSettled(ownerPage, 20_000);

  const incidentId = ownerPage.url().split('/incidents/')[1]?.split('?')[0] ?? '';

  // Read invite join link via UI
  await ownerPage.click('[data-testid="invite-modal-btn"]');
  const joinUrl = await ownerPage.locator('[data-testid="invite-join-url"]').inputValue();
  await ownerPage.locator('.modal-backdrop button:has-text("Close")').click().catch(() => undefined);

  // 2. FireMobile rapid double-click join (INV-L1-UNIQUE-JOIN)
  await firePage.goto(joinUrl, { waitUntil: 'domcontentloaded' });
  await firePage.waitForSelector('[data-testid="join-name-input"]');
  await firePage.fill('[data-testid="join-name-input"]', 'Capt. Rao');
  await firePage.locator('[data-testid="join-role-select"] button[data-role="fire"]').click();
  // Wait for GET /join/:token metadata to resolve so button is enabled before rapid double-click
  await firePage.waitForSelector('[data-testid="join-submit-btn"]:not([disabled])', { timeout: 10_000 });

  const joinBtn = firePage.locator('[data-testid="join-submit-btn"]');
  await Promise.all([
    joinBtn.click({ force: true }),
    joinBtn.dispatchEvent('click'),
  ]).catch(() => undefined);
  await firePage.waitForURL(/\/incidents\/inc-/, { timeout: 15_000 }).catch(() => undefined);
  await ownerPage.waitForTimeout(1500);
  await dismissSitrepIfOpen(firePage);

  const raoCount = await ownerPage.locator('[data-testid="roster-panel"]').evaluate((el) => {
    const items = Array.from(el.querySelectorAll('[data-testid^="roster-item-"]'));
    return items.filter((item) => item.textContent?.includes('Capt. Rao')).length;
  });

  if (raoCount !== 1) {
    const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l1-double-join');
    ctx.recordCheck(false, {
      invariantId: 'INV-L1-UNIQUE-JOIN',
      level: 1,
      category: 'Functional UI / End-to-end workflow',
      requirementIds: ['FR-1.3'],
      summary: `Rapid double-click on Join created ${raoCount} roster entries for Capt. Rao`,
      expected: 'Exactly 1 roster entry for Capt. Rao',
      observed: `${raoCount} entries in [data-testid="roster-panel"]`,
      reproSteps: ['Open invite join link', 'Wait for button enabled', 'Fill "Capt. Rao" and double-click Enter incident rapidly'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  // 3. Mobile responsive ergonomics (INV-L1-MOBILE-ERGONOMICS)
  const mobileAudit = await firePage.evaluate(() => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const navBtns = Array.from(document.querySelectorAll('.field-nav-btn'));
    const smallBtns = navBtns.filter((b) => b.getBoundingClientRect().height < 44).length;
    return { overflow, navCount: navBtns.length, smallBtns };
  });
  if (mobileAudit.overflow || mobileAudit.smallBtns > 0 || mobileAudit.navCount < 5) {
    const shot = await safeScreenshot(firePage, ctx.reportDir, 'l1-mobile-ergonomics');
    ctx.recordCheck(false, {
      invariantId: 'INV-L1-MOBILE-ERGONOMICS',
      level: 1,
      category: 'Responsive mobile UI',
      requirementIds: ['NFR-8.2'],
      summary: 'Mobile field layout failed ergonomics check',
      expected: 'No horizontal overflow, 5 bottom tabs, touch target height >= 44px',
      observed: JSON.stringify(mobileAudit),
      reproSteps: ['Open incident room at 390x844 viewport', 'Measure scrollWidth and bottom nav button heights'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  // Medic joins
  await medicPage.goto(joinUrl, { waitUntil: 'domcontentloaded' });
  await medicPage.waitForSelector('[data-testid="join-submit-btn"]:not([disabled])', { timeout: 10_000 });
  await medicPage.fill('[data-testid="join-name-input"]', 'Lead Nair');
  await medicPage.locator('[data-testid="join-role-select"] button[data-role="paramedics"]').click();
  await medicPage.click('[data-testid="join-submit-btn"]');
  await medicPage.waitForURL(/\/incidents\/inc-/);
  await ownerPage.waitForTimeout(1000);
  await dismissSitrepIfOpen(medicPage);

  const fireSession = await firePage.evaluate((incId) => {
    const raw = sessionStorage.getItem(`aegis:session:${incId}`);
    return raw ? JSON.parse(raw) : null;
  }, incidentId);

  // 4. Spatial sync, coordinate truth & boundary superseding (INV-L3-SPATIAL-CONVERGENCE)
  const pinLat = 18.5625;
  const pinLon = 73.6955;
  const pinRes = await fetch(`${ctx.apiUrl}/api/incidents/${incidentId}/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${fireSession?.participantToken}` },
    body: JSON.stringify({
      kind: 'pin',
      category: 'hazard',
      label: 'Venting Cylinder Bldg C',
      geometry: { type: 'Point', coordinates: { latitude: pinLat, longitude: pinLon } },
    }),
  }).then((r) => r.json());

  const z1Res = await fetch(`${ctx.apiUrl}/api/incidents/${incidentId}/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${fireSession?.participantToken}` },
    body: JSON.stringify({
      kind: 'hazard_zone',
      label: 'North No-Go',
      geometry: {
        type: 'Polygon',
        coordinates: [
          { latitude: 18.562, longitude: 73.694 },
          { latitude: 18.563, longitude: 73.694 },
          { latitude: 18.563, longitude: 73.695 },
        ],
      },
    }),
  }).then((r) => r.json());

  await fetch(`${ctx.apiUrl}/api/incidents/${incidentId}/annotations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${fireSession?.participantToken}` },
    body: JSON.stringify({
      kind: 'hazard_zone',
      label: 'North No-Go',
      geometry: {
        type: 'Polygon',
        coordinates: [
          { latitude: 18.562, longitude: 73.694 },
          { latitude: 18.564, longitude: 73.694 },
          { latitude: 18.564, longitude: 73.696 },
        ],
      },
      supersedesId: z1Res?.annotation?.id,
    }),
  });

  await ownerPage.waitForTimeout(1500);
  await assertEntityGeospatialTruth(ownerPage, ctx, `ann:${pinRes?.annotation?.id}`, pinLat, pinLon, 25);

  const ownerEntities = await listMapEntities(ownerPage);
  const cylinderPins = ownerEntities.filter((e) => e.id.startsWith('ann:') && e.labelText?.includes('Venting Cylinder Bldg C'));
  const northZones = ownerEntities.filter((e) => e.id.startsWith('annl:') && e.labelText?.includes('North No-Go'));
  if (cylinderPins.length !== 1 || northZones.length !== 1) {
    const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l3-spatial-dup');
    ctx.recordCheck(false, {
      invariantId: 'INV-L3-SPATIAL-CONVERGENCE',
      level: 3,
      category: 'Real-time and multi-user',
      requirementIds: ['FR-2.4', 'FR-4.3'],
      summary: 'Duplicate spatial markers or stale superseded boundary active on map',
      expected: '1 Venting Cylinder pin and 1 active North No-Go zone (v2)',
      observed: `cylinderPins=${cylinderPins.length}, northZones=${northZones.length}`,
      reproSteps: ['Place hazard pin and hazard zone v1', 'Supersede zone with v2', 'Count active Cesium entities on owner screen'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  // 5. Urgent order & honest acknowledgement (INV-L1-HONEST-ACK)
  await ownerPage.locator('[data-testid="comms-urgent-toggle"]').check();
  await ownerPage.fill('[data-testid="comms-input"]', 'All crews pull back north of access road');
  await ownerPage.click('[data-testid="comms-send-btn"]');
  await firePage.waitForSelector('[data-testid="flash-order-banner"]', { timeout: 10_000 });
  await firePage.click('[data-testid="flash-order-ack-btn"]');
  await ownerPage.waitForTimeout(1500);

  const ownerAckText = (await ownerPage.locator('[data-testid="flash-order-ack-count"]').textContent()) ?? '';
  if (!/Acknowledged\s+[1-9]\d*\//.test(ownerAckText)) {
    const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l1-optimistic-ack-lie');
    ctx.recordCheck(false, {
      invariantId: 'INV-L1-HONEST-ACK',
      level: 1,
      category: 'Functional UI',
      requirementIds: ['FR-4.2', 'FR-4.4'],
      summary: 'Responder acknowledgement was not persisted to owner view',
      expected: 'Owner ack count >= 1 after FireMobile taps Acknowledge',
      observed: ownerAckText,
      reproSteps: ['Owner issues urgent order', 'FireMobile taps Acknowledge', 'Read owner [data-testid="flash-order-ack-count"]'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  // 6. Offline outbox & reconnect sync recovery (INV-L3-OFFLINE-RECOVERY)
  await medicPage.locator('.field-nav-btn:has-text("Comms")').click();
  await medicContext.setOffline(true);
  await medicPage.waitForTimeout(500);
  await medicPage.fill('[data-testid="comms-input"]', 'Staging ambulance at West Gate');
  await medicPage.click('[data-testid="comms-send-btn"]');

  await ownerPage.fill('[data-testid="comms-input"]', 'Gas utility isolating main valve');
  await ownerPage.click('[data-testid="comms-send-btn"]');
  await ownerPage.waitForTimeout(600);

  await medicContext.setOffline(false);
  await medicPage.waitForTimeout(4000);

  const ownerCommsText = (await ownerPage.locator('[data-testid="comms-panel"]').textContent()) ?? '';
  const medicCommsText = (await medicPage.locator('[data-testid="comms-panel"]').textContent()) ?? '';
  const ownerMatches = (ownerCommsText.match(/Staging ambulance at West Gate/g) ?? []).length;

  if (ownerMatches !== 1 || !medicCommsText.includes('Gas utility isolating main valve')) {
    const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l3-offline-recovery');
    ctx.recordCheck(false, {
      invariantId: 'INV-L3-OFFLINE-RECOVERY',
      level: 3,
      category: 'Network and recovery',
      requirementIds: ['NFR-8.3', 'FR-4.2'],
      summary: 'Offline message outbox dropped or missed message not synced on reconnect',
      expected: 'Owner sees "Staging ambulance at West Gate" exactly once; Medic sees "Gas utility isolating main valve"',
      observed: `ownerMatches=${ownerMatches}, medicReceived=${medicCommsText.includes('Gas utility isolating main valve')}`,
      reproSteps: ['Take MedicMobile offline', 'Send message from MedicMobile and OwnerDesktop', 'Restore MedicMobile online and wait 4s'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  // 7. Late-joiner SitRep auto-trigger (INV-L3-LATE-JOIN-SITREP)
  await latePage.goto(joinUrl, { waitUntil: 'domcontentloaded' });
  await latePage.waitForSelector('[data-testid="join-submit-btn"]:not([disabled])', { timeout: 10_000 });
  await latePage.fill('[data-testid="join-name-input"]', 'Hazmat Lead Joshi');
  await latePage.locator('[data-testid="join-role-select"] button[data-role="hazmat"]').click();
  await latePage.click('[data-testid="join-submit-btn"]');
  await latePage.waitForURL(/\/incidents\/inc-/);
  const sitrepAppeared = await latePage
    .waitForSelector('[data-testid="sitrep-modal"]', { timeout: 8000 })
    .then(() => true)
    .catch(() => false);
  const sitrepText = sitrepAppeared ? ((await latePage.locator('[data-testid="sitrep-modal"]').textContent()) ?? '') : '';
  if (!sitrepAppeared || !sitrepText.includes('All crews pull back north of access road')) {
    const shot = await safeScreenshot(latePage, ctx.reportDir, 'l3-late-join-sitrep');
    ctx.recordCheck(false, {
      invariantId: 'INV-L3-LATE-JOIN-SITREP',
      level: 3,
      category: 'Situation brief',
      requirementIds: ['FR-5.1'],
      summary: 'Late-joiner SitRep modal missing or omitted active urgent order',
      expected: 'SitRepModal auto-opens displaying active urgent order',
      observed: `appeared=${sitrepAppeared}`,
      reproSteps: ['Join incident after > 3 events', 'Wait for [data-testid="sitrep-modal"]'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  // 8. Run Level 2 Telemetry, FOV, Dynamic Schema, Video, and Freshness probes INSIDE active IncidentRoomPage
  //    where DroneInspectorPanel, VideoTile, and runtimeFlags are live!
  await assertDroneTelemetryBinding(ownerPage, ctx);
  await assertDroneFovRendered(ownerPage, ctx, 'drone-1');
  await assertDynamicTelemetrySchema(ownerPage, ctx);
  await runVideoProbes(ownerPage, ctx);
  await assertTelemetryDelayAndOfflineFreshness(ownerPage, ctx);

  // 9. Security boundary, closure lock & immutable audit review
  const unauthRes = await fetch(`${ctx.apiUrl}/api/incidents/${incidentId}`);
  const outsiderPage = await outsiderContext.newPage();
  const reviewToken = await ownerPage.evaluate((incId) => {
    const raw = sessionStorage.getItem(`aegis:session:${incId}`);
    return raw ? JSON.parse(raw).reviewToken : null;
  }, incidentId);

  await ownerPage.click('[data-testid="end-incident-btn"]');
  await ownerPage.click('[data-testid="end-incident-confirm-btn"]');
  await ownerPage.waitForURL(/\/review\/inc-/);
  await firePage.waitForTimeout(1000);

  const fireClosedText = (await firePage.textContent('body')) ?? '';
  const joinClosedRes = await fetch(`${ctx.apiUrl}/api/incidents/join/${joinUrl.split('/join/')[1]}`);
  const closedWriteRes = await fetch(`${ctx.apiUrl}/api/incidents/${incidentId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${fireSession?.participantToken}` },
    body: JSON.stringify({ clientMsgId: 'post-close-test', scope: 'everyone', text: 'Should be rejected' }),
  });

  if (
    ![401, 403].includes(unauthRes.status) ||
    closedWriteRes.status !== 410 ||
    joinClosedRes.status !== 410 ||
    !fireClosedText.toLowerCase().includes('closed')
  ) {
    ctx.recordCheck(false, {
      invariantId: 'INV-L3-SECURITY-BOUNDARY',
      level: 3,
      category: 'Security and access isolation',
      requirementIds: ['FR-1.5', 'FR-1.6', 'NFR-8.4'],
      summary: 'Incident security isolation or closed-write lock failed',
      expected: 'Unauth GET -> 401/403, post-close write/join -> 410, FireMobile shows closed notice',
      observed: `unauth=${unauthRes.status}, closedWrite=${closedWriteRes.status}, joinAfterClose=${joinClosedRes.status}, fireClosedUI=${fireClosedText.toLowerCase().includes('closed')}`,
      reproSteps: ['GET /api/incidents/:id without token', 'End incident', 'POST message / GET join link after close'],
    });
  } else {
    ctx.recordCheck(true);
  }

  // Review page read-only check & timeline integrity
  const reviewEditableCount = await ownerPage.locator('[data-testid="comms-input"], [data-testid="end-incident-btn"], [data-testid="map-tool-bar"]').count();
  const reviewData = await fetch(`${ctx.apiUrl}/api/incidents/${incidentId}/review?token=${reviewToken}`).then((r) => r.json());
  const timeline: Array<{ seq: number; timestamp: number; type: string; actor: { name: string } }> = reviewData?.timeline ?? [];
  let monotonic = true;
  for (let i = 1; i < timeline.length; i++) {
    if (timeline[i].timestamp < timeline[i - 1].timestamp || timeline[i].seq <= timeline[i - 1].seq) {
      monotonic = false;
      break;
    }
  }
  const hasUnknownActor = timeline.some((e) => e.actor?.name === 'Unknown');
  const hasAckEvent = timeline.some((e) => e.type === 'message.acknowledged');
  const hasStart = timeline.some((e) => e.type === 'incident.started');
  const hasClose = timeline.some((e) => e.type === 'incident.closed');

  if (!monotonic || hasUnknownActor || !hasAckEvent || !hasStart || !hasClose || reviewEditableCount > 0) {
    const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l3-audit-integrity');
    ctx.recordCheck(false, {
      invariantId: 'INV-L3-AUDIT-INTEGRITY',
      level: 3,
      category: 'Audit and history',
      requirementIds: ['FR-5.2', 'FR-5.3', 'NFR-8.5'],
      summary: 'Post-incident audit trail failed ordering, attribution, completeness, or read-only invariants',
      expected: 'Monotonic timestamps/seq, zero Unknown actors, contains started/acknowledged/closed, zero edit controls',
      observed: `monotonic=${monotonic}, hasUnknownActor=${hasUnknownActor}, hasAck=${hasAckEvent}, hasStart=${hasStart}, hasClose=${hasClose}, editableControls=${reviewEditableCount}`,
      reproSteps: ['End incident and fetch /api/incidents/:id/review', 'Inspect timeline order, actors, and review DOM'],
      screenshotPath: shot,
    });
  } else {
    ctx.recordCheck(true);
  }

  await outsiderPage.close();
  await lateContext.close();
  await fireContext.close();
  await medicContext.close();
  await outsiderContext.close();

  return { ownerPage, incidentId };
}
