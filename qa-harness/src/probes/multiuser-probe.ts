import type { Browser, Page } from 'playwright';
import { safeScreenshot, type ProbeContext } from '../types.js';
import {
  assertCesiumCanvasRendered,
  assertDroneFovRendered,
  assertEntityGeospatialTruth,
  listMapEntities,
  waitForCesiumSettled,
} from './cesium-probe.js';
import {
  assertDroneTelemetryBinding,
  assertDynamicTelemetrySchema,
  assertTelemetryDelayAndOfflineFreshness,
} from './telemetry-probe.js';
import { runVideoProbes, waitForCondition } from './video-probe.js';

async function dismissSitrepIfOpen(page: Page): Promise<void> {
  const modal = page.locator('[data-testid="sitrep-modal"]');
  const visible = await modal.isVisible().catch(() => false);
  if (visible) {
    await modal.locator('button:has-text("Enter situation room")').click().catch(() => undefined);
    await modal.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => undefined);
  }
}

export async function runMultiUserAndRoomProbes(
  browser: Browser,
  ctx: ProbeContext,
  attachErrorListeners: (page: Page, label: string) => void,
): Promise<void> {
  const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const fireContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const medicContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const lateContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const outsiderContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });

  try {
    const ownerPage = await ownerContext.newPage();
    const firePage = await fireContext.newPage();
    const medicPage = await medicContext.newPage();
    const latePage = await lateContext.newPage();
    const outsiderPage = await outsiderContext.newPage();

    attachErrorListeners(ownerPage, 'OwnerDesktop');
    attachErrorListeners(firePage, 'FireMobile');
    attachErrorListeners(medicPage, 'MedicMobile');
    attachErrorListeners(latePage, 'LateJoinMobile');
    attachErrorListeners(outsiderPage, 'Outsider');

    // Black-box WebSocket wire observer on FireMobile to verify post-close telemetry revocation
    let incidentClosedAtMs: number | null = null;
    const postCloseTelemetryFrames: string[] = [];
    firePage.on('websocket', (ws) => {
      ws.on('framereceived', (frame) => {
        if (incidentClosedAtMs === null) return;
        const payload = typeof frame.payload === 'string' ? frame.payload : '';
        if (payload.includes('/telemetry/') || payload.includes('telemetry:wildcard')) {
          postCloseTelemetryFrames.push(payload.slice(0, 120));
        }
      });
    });

    // 1. Wait for drones to load before starting incident so assignedDroneIds is populated.
    await ownerPage.goto(ctx.appUrl, { waitUntil: 'domcontentloaded' });
    await ownerPage.waitForSelector('[data-testid="device-row-drone-1"]', { timeout: 15_000 });
    await ownerPage.waitForSelector('[data-testid="start-incident-btn"]');
    await ownerPage.click('[data-testid="start-incident-btn"]');
    await ownerPage.fill('[data-testid="incident-title-input"]', 'Warehouse 4 Chemical Fire');
    await ownerPage.click('[data-testid="incident-create-submit"]');
    await ownerPage.waitForURL(/\/incidents\/inc-/);
    await ownerPage.waitForSelector('[data-testid="dynamic-telemetry-section"]', { timeout: 15_000 });
    await dismissSitrepIfOpen(ownerPage);

    const cesiumSettled = await waitForCesiumSettled(ownerPage, 20_000);
    if (!cesiumSettled) {
      const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'cesium-never-settled');
      ctx.recordCheck(false, {
        invariantId: 'INV-L2-CESIUM-CANVAS',
        level: 2,
        category: 'Map and geospatial',
        requirementIds: ['FR-2.1'],
        summary: 'Cesium map did not settle within 20s on incident load',
        expected: 'window.__aegisMapProbe.isSettled() true for 3 consecutive checks within 20s',
        observed: 'settled=false',
        reproSteps: ['Create incident and wait up to 20s for Cesium map settlement'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }
    await assertCesiumCanvasRendered(ownerPage, ctx, 'owner-cesium-canvas');

    const incidentId = ownerPage.url().split('/incidents/')[1]?.split('?')[0] ?? '';

    // Read invite join link via UI
    await ownerPage.click('[data-testid="invite-modal-btn"]');
    const joinUrl = await ownerPage.locator('[data-testid="invite-join-url"]').inputValue();
    await ownerPage.locator('.modal-backdrop button:has-text("Close")').click();

    // 2. FireMobile rapid double-click join (INV-L1-UNIQUE-JOIN) using trusted browser clicks
    await firePage.goto(joinUrl, { waitUntil: 'domcontentloaded' });
    await firePage.waitForSelector('[data-testid="join-name-input"]');
    await firePage.fill('[data-testid="join-name-input"]', 'Capt. Rao');
    await firePage.locator('[data-testid="join-role-select"] button[data-role="fire"]').click();
    await firePage.waitForSelector('[data-testid="join-submit-btn"]:not([disabled])', { timeout: 10_000 });

    const joinBtn = firePage.locator('[data-testid="join-submit-btn"]');
    await joinBtn.dblclick({ delay: 10 }).catch(async () => {
      // If first click navigated or disabled button immediately, that's expected
      await joinBtn.click({ delay: 10 }).catch(() => undefined);
    });
    await firePage.waitForURL(/\/incidents\/inc-/, { timeout: 15_000 });
    await dismissSitrepIfOpen(firePage);

    await waitForCondition(async () => {
      const text = (await ownerPage.locator('[data-testid="roster-panel"]').textContent()) ?? '';
      return text.includes('Capt. Rao');
    }, 8_000, 250);
    // Allow a brief settle in case a duplicate join request finishes slightly after the first
    await ownerPage.waitForTimeout(800);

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
        reproSteps: ['Open invite join link', 'Wait for button enabled', 'Fill "Capt. Rao" and dblclick Enter incident'],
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
      const tinyTextBtns = navBtns.filter((b) => parseFloat(getComputedStyle(b).fontSize) < 11).length;
      return { overflow, navCount: navBtns.length, smallBtns, tinyTextBtns };
    });
    if (mobileAudit.overflow || mobileAudit.smallBtns > 0 || mobileAudit.tinyTextBtns > 0 || mobileAudit.navCount < 5) {
      const shot = await safeScreenshot(firePage, ctx.reportDir, 'l1-mobile-ergonomics');
      ctx.recordCheck(false, {
        invariantId: 'INV-L1-MOBILE-ERGONOMICS',
        level: 1,
        category: 'Responsive mobile UI',
        requirementIds: ['NFR-8.2'],
        summary: 'Mobile field layout failed ergonomics check',
        expected: 'No horizontal overflow, 5 bottom tabs, touch target height >= 44px, fontSize >= 11px',
        observed: JSON.stringify(mobileAudit),
        reproSteps: ['Open incident room at 390x844 viewport', 'Measure scrollWidth, bottom nav heights, and font sizes'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // Medic joins via UI
    await medicPage.goto(joinUrl, { waitUntil: 'domcontentloaded' });
    await medicPage.waitForSelector('[data-testid="join-submit-btn"]:not([disabled])', { timeout: 10_000 });
    await medicPage.fill('[data-testid="join-name-input"]', 'Lead Nair');
    await medicPage.locator('[data-testid="join-role-select"] button[data-role="paramedics"]').click();
    await medicPage.click('[data-testid="join-submit-btn"]');
    await medicPage.waitForURL(/\/incidents\/inc-/);
    await dismissSitrepIfOpen(medicPage);
    await waitForCondition(async () => {
      const text = (await ownerPage.locator('[data-testid="roster-panel"]').textContent()) ?? '';
      return text.includes('Lead Nair');
    }, 8_000, 250);
    await waitForCesiumSettled(medicPage, 15_000);

    // 4. UI-driven spatial sync, coordinate truth & boundary superseding (INV-L3-SPATIAL-CONVERGENCE)
    // Switch owner map to 2D top-down for clean unambiguous canvas picking away from toolbar edges
    await ownerPage.click('[data-testid="map-view-2d"]');
    await waitForCesiumSettled(ownerPage, 8_000);
    await ownerPage.waitForTimeout(900);

    const mapLocator = ownerPage.locator('[data-testid="map-canvas"]');
    const mapBox = await mapLocator.boundingBox();
    if (!mapBox) throw new Error('Map canvas bounding box unavailable');

    // Compute a safe screen target near drone-1 so it is clearly visible on-screen
    const pinTarget = await ownerPage.evaluate(() => {
      const probe = window.__aegisMapProbe;
      if (!probe) return null;
      const drone = probe.listEntities().find((e) => e.id === 'drone:drone-1' && e.cartographic);
      const baseLat = drone?.cartographic?.latitude ?? 18.562;
      const baseLon = drone?.cartographic?.longitude ?? 73.695;
      const baseH = drone?.cartographic?.height ?? 0;
      const targetLat = baseLat + 0.00045;
      const targetLon = baseLon + 0.00045;
      const xy = probe.projectDegreesToCanvas(targetLat, targetLon, baseH);
      return { baseLat, baseLon, baseH, targetLat, targetLon, xy };
    });

    const pinClickX =
      pinTarget?.xy && pinTarget.xy.x > 60 && pinTarget.xy.x < mapBox.width - 60 && pinTarget.xy.y > 110 && pinTarget.xy.y < mapBox.height - 80
        ? mapBox.x + pinTarget.xy.x
        : mapBox.x + mapBox.width * 0.55;
    const pinClickY =
      pinTarget?.xy && pinTarget.xy.x > 60 && pinTarget.xy.x < mapBox.width - 60 && pinTarget.xy.y > 110 && pinTarget.xy.y < mapBox.height - 80
        ? mapBox.y + pinTarget.xy.y
        : mapBox.y + mapBox.height * 0.55;

    // Place pin through real UI and observe the backend response emitted by that click
    await ownerPage.click('[data-testid="map-tool-pin"]');
    await ownerPage.mouse.click(pinClickX, pinClickY);
    await ownerPage.fill('[data-testid="map-draft-label"]', 'Venting Cylinder Bldg C');

    const pinResponsePromise = ownerPage.waitForResponse(
      (r) => r.url().includes(`/api/incidents/${incidentId}/annotations`) && r.request().method() === 'POST',
      { timeout: 10_000 },
    );
    await ownerPage.click('[data-testid="map-draft-save"]');
    const pinResponse = await pinResponsePromise;
    const pinBody = (await pinResponse.json()) as {
      annotation?: { id: string; geometry: { type: string; coordinates: { latitude: number; longitude: number } } };
    };
    const pinAnnId = pinBody.annotation?.id;
    const pinLat = pinBody.annotation?.geometry.coordinates.latitude;
    const pinLon = pinBody.annotation?.geometry.coordinates.longitude;

    if (!pinResponse.ok() || !pinAnnId || typeof pinLat !== 'number' || typeof pinLon !== 'number') {
      throw new Error(`UI pin save failed: HTTP ${pinResponse.status()}`);
    }

    // Place hazard_zone v1 through real UI
    await ownerPage.click('[data-testid="map-tool-hazard_zone"]');
    const cx = mapBox.x + mapBox.width * 0.45;
    const cy = mapBox.y + mapBox.height * 0.62;
    await ownerPage.mouse.click(cx - 50, cy - 30);
    await ownerPage.mouse.click(cx + 50, cy - 30);
    await ownerPage.mouse.click(cx, cy + 45);
    await ownerPage.fill('[data-testid="map-draft-label"]', 'North No-Go');
    await ownerPage.click('[data-testid="map-draft-save"]');

    await waitForCondition(async () => {
      const ents = await listMapEntities(ownerPage);
      return ents.some((e) => e.id.startsWith('annl:') && e.labelText?.includes('North No-Go'));
    }, 8_000, 250);

    // Supersede hazard_zone v1 -> v2 through real UI
    await ownerPage.click('[data-testid="map-tool-hazard_zone"]');
    await ownerPage.locator('[data-testid="map-draft-supersede"]').selectOption({ index: 1 });
    await ownerPage.mouse.click(cx - 70, cy - 40);
    await ownerPage.mouse.click(cx + 70, cy - 40);
    await ownerPage.mouse.click(cx + 10, cy + 60);
    await ownerPage.fill('[data-testid="map-draft-label"]', 'North No-Go');
    await ownerPage.click('[data-testid="map-draft-save"]');

    // Wait for convergence on BOTH OwnerDesktop and MedicMobile
    await waitForCondition(async () => {
      const ownerEnts = await listMapEntities(ownerPage);
      const medicEnts = await listMapEntities(medicPage);
      const ownerV2 = ownerEnts.some((e) => e.id.startsWith('annl:') && e.labelText?.includes('North No-Go') && e.labelText?.includes('(v2)'));
      const medicV2 = medicEnts.some((e) => e.id.startsWith('annl:') && e.labelText?.includes('North No-Go') && e.labelText?.includes('(v2)'));
      return ownerV2 && medicV2;
    }, 8_000, 300);

    await assertEntityGeospatialTruth(ownerPage, ctx, `ann:${pinAnnId}`, pinLat, pinLon, 25);

    const ownerEntities = await listMapEntities(ownerPage);
    const medicEntities = await listMapEntities(medicPage);
    const ownerPins = ownerEntities.filter((e) => e.id.startsWith('ann:') && e.labelText?.includes('Venting Cylinder Bldg C'));
    const ownerZones = ownerEntities.filter((e) => e.id.startsWith('annl:') && e.labelText?.includes('North No-Go'));
    const ownerHasV2 = ownerZones.some((e) => e.labelText?.includes('(v2)'));

    const medicPins = medicEntities.filter((e) => e.id.startsWith('ann:') && e.labelText?.includes('Venting Cylinder Bldg C'));
    const medicZones = medicEntities.filter((e) => e.id.startsWith('annl:') && e.labelText?.includes('North No-Go'));
    const medicHasV2 = medicZones.some((e) => e.labelText?.includes('(v2)'));

    if (
      ownerPins.length !== 1 ||
      ownerZones.length !== 1 ||
      !ownerHasV2 ||
      medicPins.length !== 1 ||
      medicZones.length !== 1 ||
      !medicHasV2
    ) {
      const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l3-spatial-dup');
      ctx.recordCheck(false, {
        invariantId: 'INV-L3-SPATIAL-CONVERGENCE',
        level: 3,
        category: 'Real-time and multi-user',
        requirementIds: ['FR-2.4', 'FR-4.3'],
        summary: 'Duplicate spatial markers, stale superseded boundary, or missing cross-client convergence',
        expected: 'Owner AND Medic each show 1 Venting Cylinder pin and 1 active North No-Go zone labeled (v2)',
        observed: `ownerPins=${ownerPins.length}, ownerZones=${ownerZones.length} (v2=${ownerHasV2}), medicPins=${medicPins.length}, medicZones=${medicZones.length} (v2=${medicHasV2})`,
        reproSteps: ['Place hazard pin and hazard zone v1 via UI', 'Supersede zone with v2 via UI', 'Compare Cesium entities on OwnerDesktop and MedicMobile'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // 5. Direct 1-to-1 message confidentiality (INV-L3-MESSAGE-CONFIDENTIALITY) using semantic locators
    await ownerPage.getByLabel('Message audience').selectOption('direct');
    const raoOptionValue = await ownerPage
      .getByLabel('Direct recipient')
      .locator('option')
      .evaluateAll((opts) => {
        const match = opts.find((o) => o.textContent?.includes('Capt. Rao'));
        return match ? (match as HTMLOptionElement).value : '';
      });
    if (raoOptionValue) {
      const secretDirectText = 'Private to Capt. Rao: hold north wall, hotspot confirmed';
      await ownerPage.getByLabel('Direct recipient').selectOption(raoOptionValue);
      await ownerPage.getByLabel('Message text').fill(secretDirectText);
      await ownerPage.getByRole('button', { name: 'Send message' }).click();

      // Switch FireMobile & MedicMobile to Comms tab to observe delivery
      await firePage.locator('.field-nav-btn:has-text("Comms")').click();
      await medicPage.locator('.field-nav-btn:has-text("Comms")').click();
      const fireReceivedDirect = await waitForCondition(async () => {
        const t = (await firePage.locator('[data-testid="comms-panel"]').textContent()) ?? '';
        return t.includes(secretDirectText);
      }, 6_000, 250);
      await medicPage.waitForTimeout(800);
      const medicTextAfterDirect = (await medicPage.locator('[data-testid="comms-panel"]').textContent()) ?? '';
      const medicLeakedDirect = medicTextAfterDirect.includes(secretDirectText);

      if (!fireReceivedDirect || medicLeakedDirect) {
        const shot = await safeScreenshot(medicPage, ctx.reportDir, 'l3-direct-msg-leak');
        ctx.recordCheck(false, {
          invariantId: 'INV-L3-MESSAGE-CONFIDENTIALITY',
          level: 3,
          category: 'Security and permissions',
          requirementIds: ['FR-4.2', 'NFR-8.4'],
          summary: medicLeakedDirect
            ? 'Direct 1-to-1 message leaked to unrelated third-party agency (Lead Nair / Paramedics)'
            : 'Direct 1-to-1 message failed to reach intended recipient Capt. Rao',
          expected: 'Capt. Rao receives direct message AND Lead Nair does NOT see it',
          observed: `fireReceivedDirect=${fireReceivedDirect}, medicLeakedDirect=${medicLeakedDirect}`,
          reproSteps: [
            'Owner selects Direct message -> Capt. Rao and sends private update',
            'Check FireMobile Comms panel (must contain message)',
            'Check MedicMobile Comms panel (must NOT contain message)',
          ],
          screenshotPath: shot,
        });
      } else {
        ctx.recordCheck(true);
      }

      // Reset Owner scope back to Everyone & FireMobile back to Map
      await ownerPage.getByLabel('Message audience').selectOption('everyone');
      await firePage.locator('.field-nav-btn:has-text("Map")').click();
    }

    // 5b. Degraded field LTE/3G throttling on FireMobile via CDP + Urgent order & honest ack (INV-L1-HONEST-ACK + INV-L3-SLOW-NETWORK-RESILIENCE)
    const fireCdp = await fireContext.newCDPSession(firePage);
    await fireCdp.send('Network.enable');
    await fireCdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 350,
      downloadThroughput: 64 * 1024,
      uploadThroughput: 32 * 1024,
    });

    await ownerPage.getByLabel('Urgent order').check();
    await ownerPage.getByLabel('Message text').fill('All crews pull back north of access road');
    await ownerPage.getByRole('button', { name: 'Send message' }).click();
    await firePage.getByRole('alert').waitFor({ state: 'visible', timeout: 12_000 });

    const bannerHeight = await firePage.getByRole('alert').evaluate((el) => el.getBoundingClientRect().height);
    if (bannerHeight < 48) {
      const shot = await safeScreenshot(firePage, ctx.reportDir, 'l1-urgent-banner-height');
      ctx.recordCheck(false, {
        invariantId: 'INV-L1-MOBILE-ERGONOMICS',
        level: 1,
        category: 'Responsive mobile UI',
        requirementIds: ['NFR-8.2', 'FR-4.4'],
        summary: `Urgent order banner height (${Math.round(bannerHeight)}px) is below 48px mobile readability floor`,
        expected: 'bannerHeight >= 48px',
        observed: `${Math.round(bannerHeight)}px`,
        reproSteps: ['Issue urgent order', 'Measure role="alert" banner height on 390x844 mobile'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // In-browser ARIA & semantic accessibility audit (INV-L3-ACCESSIBILITY)
    const a11yAudit = await ownerPage.evaluate(() => {
      const statusPills = Array.from(document.querySelectorAll('[data-freshness]'));
      const pillsMissingAria = statusPills.filter(
        (el) => el.getAttribute('role') !== 'status' || !(el.getAttribute('aria-label') ?? '').trim(),
      ).length;
      const alertBanner = document.querySelector('[role="alert"][aria-live="assertive"]');
      const visibleControls = Array.from(document.querySelectorAll('button, input, select, textarea')).filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      });
      const unlabeledControls = visibleControls
        .filter((el) => {
          const aria = (el.getAttribute('aria-label') ?? el.getAttribute('aria-labelledby') ?? '').trim();
          const text = (el.textContent ?? '').trim();
          const title = (el.getAttribute('title') ?? '').trim();
          const id = el.getAttribute('id');
          const hasForLabel = id ? Boolean(document.querySelector(`label[for="${CSS.escape(id)}"]`)) : false;
          const insideLabel = Boolean(el.closest('label'));
          return !aria && !text && !title && !hasForLabel && !insideLabel;
        })
        .map((el) => el.outerHTML.slice(0, 80));
      const ids = Array.from(document.querySelectorAll('[id]')).map((el) => el.id).filter(Boolean);
      const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
      return {
        statusPillCount: statusPills.length,
        pillsMissingAria,
        hasAssertiveAlert: Boolean(alertBanner),
        unlabeledCount: unlabeledControls.length,
        unlabeledSample: unlabeledControls.slice(0, 3),
        dupIds,
      };
    });
    if (
      a11yAudit.statusPillCount === 0 ||
      a11yAudit.pillsMissingAria > 0 ||
      !a11yAudit.hasAssertiveAlert ||
      a11yAudit.unlabeledCount > 0 ||
      a11yAudit.dupIds.length > 0
    ) {
      const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l3-accessibility-audit');
      ctx.recordCheck(false, {
        invariantId: 'INV-L3-ACCESSIBILITY',
        level: 3,
        category: 'Accessibility',
        requirementIds: ['NFR-8.2'],
        summary: 'Live incident room failed ARIA semantic accessibility audit',
        expected: 'All freshness pills have role="status" + aria-label, urgent order has assertive role="alert", 0 unlabeled controls, 0 duplicate IDs',
        observed: JSON.stringify(a11yAudit),
        reproSteps: ['Inspect live IncidentRoomPage with active urgent order', 'Run DOM ARIA & label audit'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    await firePage.getByRole('alert').click();
    const ackConvergedUnder3G = await waitForCondition(async () => {
      const t = (await ownerPage.locator('[data-testid="flash-order-ack-count"]').textContent()) ?? '';
      return /Acknowledged\s+[1-9]\d*\//.test(t);
    }, 10_000, 250);

    // Restore normal network on FireMobile after verifying throttled 3G convergence
    await fireCdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await fireCdp.detach().catch(() => undefined);

    if (!ackConvergedUnder3G) {
      const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l3-slow-network-ack');
      ctx.recordCheck(false, {
        invariantId: 'INV-L3-SLOW-NETWORK-RESILIENCE',
        level: 3,
        category: 'Network and recovery',
        requirementIds: ['NFR-8.3'],
        summary: 'Urgent order acknowledgement did not converge within 10s under 350ms/64KBps throttled field network',
        expected: 'Owner ack counter increments within 10s under CDP 3G throttling',
        observed: (await ownerPage.locator('[data-testid="flash-order-ack-count"]').textContent()) ?? 'missing',
        reproSteps: ['Throttle FireMobile via CDP to 350ms latency / 64KBps down / 32KBps up', 'Issue urgent order and tap acknowledge'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    await ownerPage.click('[data-testid="flash-order-ack-count"]');
    const ownerAckText = (await ownerPage.locator('[data-testid="flash-order-ack-count"]').textContent()) ?? '';
    const ownerAckDetail = (await ownerPage.locator('.flash-ack-detail').textContent().catch(() => '')) ?? '';
    const ackMatch = ownerAckText.match(/Acknowledged\s+(\d+)\/(\d+)/);
    const ackNum = ackMatch ? Number(ackMatch[1]) : 0;
    const ackDenom = ackMatch ? Number(ackMatch[2]) : 0;
    // Active non-sender eligible recipients = Capt. Rao + Lead Nair = 2
    if (ackNum < 1 || ackDenom !== 2 || !ownerAckDetail.includes('Confirmed: Capt. Rao')) {
      const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l1-optimistic-ack-lie');
      ctx.recordCheck(false, {
        invariantId: 'INV-L1-HONEST-ACK',
        level: 1,
        category: 'Functional UI',
        requirementIds: ['FR-4.2', 'FR-4.4'],
        summary: 'Responder acknowledgement was not honestly persisted with accurate recipient denominator',
        expected: 'Acknowledged >=1/2 with Confirmed: Capt. Rao in ack details',
        observed: `ackText="${ownerAckText}", denom=${ackDenom}, detail="${ownerAckDetail}"`,
        reproSteps: ['Owner issues urgent order with 2 non-sender active participants', 'FireMobile taps Acknowledge', 'Expand owner ack details'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // 6. Offline outbox & reconnect sync recovery (INV-L3-OFFLINE-RECOVERY)
    await ctx.withExpectedFault('offline-client', async () => {
      await medicContext.setOffline(true);
      await medicPage.waitForTimeout(500);
      await medicPage.getByLabel('Message text').fill('Staging ambulance at West Gate');
      await medicPage.getByRole('button', { name: 'Send message' }).click();

      await ownerPage.getByLabel('Message text').fill('Gas utility isolating main valve');
      await ownerPage.getByRole('button', { name: 'Send message' }).click();
      await waitForCondition(async () => {
        const t = (await ownerPage.locator('[data-testid="comms-panel"]').textContent()) ?? '';
        return t.includes('Gas utility isolating main valve');
      }, 5_000, 200);

      await medicContext.setOffline(false);
      await waitForCondition(async () => {
        const oText = (await ownerPage.locator('[data-testid="comms-panel"]').textContent()) ?? '';
        const mText = (await medicPage.locator('[data-testid="comms-panel"]').textContent()) ?? '';
        return oText.includes('Staging ambulance at West Gate') && mText.includes('Gas utility isolating main valve') && !mText.includes('Queued');
      }, 10_000, 300);
    });

    const ownerCommsText = (await ownerPage.locator('[data-testid="comms-panel"]').textContent()) ?? '';
    const medicCommsText = (await medicPage.locator('[data-testid="comms-panel"]').textContent()) ?? '';
    const ownerMatches = (ownerCommsText.match(/Staging ambulance at West Gate/g) ?? []).length;
    const medicSelfMatches = (medicCommsText.match(/Staging ambulance at West Gate/g) ?? []).length;
    const medicStillQueued = medicCommsText.includes('Queued');

    if (ownerMatches !== 1 || medicSelfMatches !== 1 || medicStillQueued || !medicCommsText.includes('Gas utility isolating main valve')) {
      const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l3-offline-recovery');
      ctx.recordCheck(false, {
        invariantId: 'INV-L3-OFFLINE-RECOVERY',
        level: 3,
        category: 'Network and recovery',
        requirementIds: ['NFR-8.3', 'FR-4.2'],
        summary: 'Offline message outbox dropped, duplicated, stayed Queued, or missed message not synced on reconnect',
        expected: 'Owner=1, Medic=1, stillQueued=false, Medic received "Gas utility isolating main valve"',
        observed: `ownerMatches=${ownerMatches}, medicSelfMatches=${medicSelfMatches}, stillQueued=${medicStillQueued}, medicReceived=${medicCommsText.includes('Gas utility isolating main valve')}`,
        reproSteps: ['Take MedicMobile offline', 'Send message from MedicMobile and OwnerDesktop', 'Restore MedicMobile online and wait for sync'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // 7. Late-joiner SitRep catch-up (INV-L3-LATE-JOIN-SITREP)
    // On mobile / when an urgent order is unacknowledged, SitRep surfaces as a non-blocking
    // "Catch-up brief available" pill that opens the modal on tap (never blocking urgent orders).
    await latePage.goto(joinUrl, { waitUntil: 'domcontentloaded' });
    await latePage.waitForSelector('[data-testid="join-submit-btn"]:not([disabled])', { timeout: 10_000 });
    await latePage.fill('[data-testid="join-name-input"]', 'Hazmat Lead Joshi');
    await latePage.locator('[data-testid="join-role-select"] button[data-role="hazmat"]').click();
    await latePage.click('[data-testid="join-submit-btn"]');
    await latePage.waitForURL(/\/incidents\/inc-/);

    const catchupFound = await waitForCondition(async () => {
      const modalVisible = await latePage.locator('[data-testid="sitrep-modal"]').isVisible().catch(() => false);
      const pillVisible = await latePage.locator('button:has-text("Catch-up brief available")').isVisible().catch(() => false);
      return modalVisible || pillVisible;
    }, 8_000, 250);

    if (catchupFound && !(await latePage.locator('[data-testid="sitrep-modal"]').isVisible().catch(() => false))) {
      await latePage.locator('button:has-text("Catch-up brief available")').click();
      await latePage.waitForSelector('[data-testid="sitrep-modal"]', { timeout: 5_000 }).catch(() => undefined);
    }
    const sitrepVisible = await latePage.locator('[data-testid="sitrep-modal"]').isVisible().catch(() => false);
    const sitrepText = sitrepVisible ? ((await latePage.locator('[data-testid="sitrep-modal"]').textContent()) ?? '') : '';

    if (!sitrepVisible || !sitrepText.includes('All crews pull back north of access road')) {
      const shot = await safeScreenshot(latePage, ctx.reportDir, 'l3-late-join-sitrep');
      ctx.recordCheck(false, {
        invariantId: 'INV-L3-LATE-JOIN-SITREP',
        level: 3,
        category: 'Situation brief',
        requirementIds: ['FR-5.1'],
        summary: 'Late-joiner SitRep brief missing or omitted active urgent order',
        expected: 'SitRep brief opens (or non-blocking pill opens it) displaying active urgent order',
        observed: `catchupFound=${catchupFound}, sitrepVisible=${sitrepVisible}`,
        reproSteps: ['Join incident after > 3 events on mobile', 'Open SitRep modal via auto-open or catch-up pill'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // 7b. Late-joiner boundary consistency (INV-L3-LATE-JOIN-CONSISTENCY): superseded v1 boundary must NOT appear active
    await dismissSitrepIfOpen(latePage);
    await waitForCesiumSettled(latePage, 12_000);
    const lateEntities = await listMapEntities(latePage);
    const lateZones = lateEntities.filter((e) => e.id.startsWith('annl:') && e.labelText?.includes('North No-Go'));
    const lateHasV2 = lateZones.some((e) => e.labelText?.includes('(v2)'));
    const lateHasStaleV1 = lateZones.some((e) => e.labelText?.includes('(v1)'));

    if (lateZones.length !== 1 || !lateHasV2 || lateHasStaleV1) {
      const shot = await safeScreenshot(latePage, ctx.reportDir, 'l3-late-join-stale-zone');
      ctx.recordCheck(false, {
        invariantId: 'INV-L3-LATE-JOIN-CONSISTENCY',
        level: 3,
        category: 'State and persistence',
        requirementIds: ['FR-2.4', 'FR-5.1'],
        summary: 'Late joiner received superseded hazard boundary as still active',
        expected: 'LateJoinMobile sees exactly 1 active North No-Go boundary labeled (v2) and 0 (v1) boundaries',
        observed: `lateZones=${lateZones.length}, labels=[${lateZones.map((z) => z.labelText).join(', ')}]`,
        reproSteps: ['Supersede North No-Go v1 with v2', 'Join mid-incident as Hazmat Lead Joshi', 'Inspect active map boundaries on LateJoinMobile'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // 8. Run Level 2 Telemetry, FOV, Dynamic Schema, Video, and Freshness probes inside active IncidentRoomPage
    await assertDroneTelemetryBinding(ownerPage, ctx);
    await assertDroneFovRendered(ownerPage, ctx, 'drone-1');
    await assertDynamicTelemetrySchema(ownerPage, ctx);
    await runVideoProbes(ownerPage, ctx);
    await assertTelemetryDelayAndOfflineFreshness(ownerPage, ctx);

    // 9. Security boundary, outsider isolation, closure lock & post-close socket revocation
    const { unauthRes, outsiderLeaked, joinClosedRes, fireClosedText, firePostCloseInputs } = await ctx.withExpectedFault(
      'expected-auth-denial',
      async () => {
        const unauth = await fetch(`${ctx.apiUrl}/api/incidents/${incidentId}`);

        // Outsider tries navigating directly to /incidents/:id without any token
        await outsiderPage.goto(`${ctx.appUrl}/incidents/${incidentId}`, { waitUntil: 'domcontentloaded' });
        await outsiderPage.waitForTimeout(800);
        const outsiderBody = ((await outsiderPage.textContent('body')) ?? '').toLowerCase();
        const leaked =
          (await outsiderPage.locator('[data-testid="map-canvas"], [data-testid="comms-panel"]').count()) > 0 ||
          outsiderBody.includes('all crews pull back') ||
          outsiderBody.includes('staging ambulance');

        // Owner ends incident via UI
        await ownerPage.click('[data-testid="end-incident-btn"]');
        await ownerPage.click('[data-testid="end-incident-confirm-btn"]');
        await ownerPage.waitForURL(/\/review\/inc-/);
        await ownerPage.waitForSelector('[data-testid="review-timeline-list"]', { timeout: 10_000 });

        await waitForCondition(async () => {
          const t = ((await firePage.textContent('body')) ?? '').toLowerCase();
          return t.includes('closed');
        }, 8_000, 250);

        // Start counting any post-close telemetry frames leaked over FireMobile's open WebSocket
        postCloseTelemetryFrames.length = 0;
        incidentClosedAtMs = Date.now();
        await firePage.waitForTimeout(1800);

        const fClosedText = (await firePage.textContent('body')) ?? '';
        const fPostCloseInputs = await firePage.locator('[data-testid="comms-input"], [data-testid="comms-send-btn"]').count();
        const jClosedRes = await fetch(`${ctx.apiUrl}/api/incidents/join/${joinUrl.split('/join/')[1]}`);
        return {
          unauthRes: unauth,
          outsiderLeaked: leaked,
          joinClosedRes: jClosedRes,
          fireClosedText: fClosedText,
          firePostCloseInputs: fPostCloseInputs,
        };
      },
    );

    if (postCloseTelemetryFrames.length > 0) {
      const shot = await safeScreenshot(firePage, ctx.reportDir, 'l3-post-close-socket-leak');
      ctx.recordCheck(false, {
        invariantId: 'INV-L3-POST-CLOSE-REVOCATION',
        level: 3,
        category: 'Security and permissions',
        requirementIds: ['FR-1.6', 'NFR-8.4'],
        summary: `External participant WebSocket still received ${postCloseTelemetryFrames.length} live telemetry frame(s) after incident closed`,
        expected: '0 telemetry WebSocket frames delivered to FireMobile after incident close',
        observed: `${postCloseTelemetryFrames.length} frames (sample: ${postCloseTelemetryFrames[0]})`,
        reproSteps: [
          'Observe FireMobile WebSocket frames via Playwright page.on("websocket")',
          'Close incident as Owner',
          'Wait 1.8s and verify 0 telemetry frames arrive on FireMobile socket',
        ],
        screenshotPath: shot,
        evidence: { sampleFrames: postCloseTelemetryFrames.slice(0, 5) },
      });
    } else {
      ctx.recordCheck(true);
    }

    if (
      ![401, 403].includes(unauthRes.status) ||
      outsiderLeaked ||
      joinClosedRes.status !== 410 ||
      !fireClosedText.toLowerCase().includes('closed') ||
      firePostCloseInputs > 0
    ) {
      const shot = await safeScreenshot(outsiderPage, ctx.reportDir, 'l3-security-boundary');
      ctx.recordCheck(false, {
        invariantId: 'INV-L3-SECURITY-BOUNDARY',
        level: 3,
        category: 'Security and access isolation',
        requirementIds: ['FR-1.5', 'FR-1.6', 'NFR-8.4'],
        summary: 'Incident security isolation, outsider lockout, or closed-write lock failed',
        expected: 'Unauth GET -> 401/403, outsider UI locked out, join after close -> 410, FireMobile shows closed notice with no send controls',
        observed: `unauth=${unauthRes.status}, outsiderLeaked=${outsiderLeaked}, joinAfterClose=${joinClosedRes.status}, fireClosedUI=${fireClosedText.toLowerCase().includes('closed')}, firePostCloseInputs=${firePostCloseInputs}`,
        reproSteps: ['GET /api/incidents/:id without token', 'Visit /incidents/:id as outsider', 'End incident and inspect FireMobile + join link'],
        screenshotPath: shot,
      });
    } else {
      ctx.recordCheck(true);
    }

    // Review page read-only check & timeline integrity strictly from rendered DOM
    const reviewEditableCount = await ownerPage
      .locator('[data-testid="comms-input"], [data-testid="end-incident-btn"], [data-testid="map-tool-bar"]')
      .count();

    const domEvents = await ownerPage.locator('[data-testid="review-timeline-list"] [data-seq]').evaluateAll((rows) =>
      rows.map((r) => ({
        seq: Number(r.getAttribute('data-seq') ?? '0'),
        type: r.getAttribute('data-event-type') ?? '',
        actor: (r.getAttribute('data-actor') ?? '').trim(),
        text: (r.textContent ?? '').trim(),
      })),
    );

    let seqMonotonic = domEvents.length >= 4;
    for (let i = 1; i < domEvents.length; i++) {
      if (domEvents[i].seq <= domEvents[i - 1].seq) {
        seqMonotonic = false;
        break;
      }
    }

    const startEvt = domEvents.find((e) => e.type === 'incident.started');
    const closeEvt = domEvents.find((e) => e.type === 'incident.closed');
    const ackEvt = domEvents.find((e) => e.type === 'message.acknowledged');
    const medicMsgEvt = domEvents.find((e) => e.type === 'message.sent' && e.text.includes('Staging ambulance at West Gate'));
    const joinedActors = new Set(domEvents.filter((e) => e.type === 'participant.joined').map((e) => e.actor));

    const actorsValid =
      startEvt?.actor === 'Incident Commander' &&
      closeEvt?.actor === 'Incident Commander' &&
      ackEvt?.actor === 'Capt. Rao' &&
      medicMsgEvt?.actor === 'Lead Nair' &&
      joinedActors.has('Capt. Rao') &&
      joinedActors.has('Lead Nair') &&
      joinedActors.has('Hazmat Lead Joshi');

    // Verify scrubbing updates review-scrubber-time
    const scrubber = ownerPage.locator('[data-testid="review-scrubber"]');
    const beforeTime = ((await ownerPage.locator('[data-testid="review-scrubber-time"]').textContent()) ?? '').trim();
    await scrubber.evaluate((el) => {
      const input = el as HTMLInputElement;
      const min = Number(input.min);
      const max = Number(input.max);
      const next = Math.max(min, max - Math.max(1000, Math.floor((max - min) * 0.5)));
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, String(next));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await ownerPage.waitForTimeout(200);
    const afterTime = ((await ownerPage.locator('[data-testid="review-scrubber-time"]').textContent()) ?? '').trim();
    const scrubberMoved = afterTime !== '' && beforeTime !== afterTime;

    if (!seqMonotonic || !actorsValid || reviewEditableCount > 0 || !scrubberMoved) {
      const shot = await safeScreenshot(ownerPage, ctx.reportDir, 'l3-audit-integrity');
      ctx.recordCheck(false, {
        invariantId: 'INV-L3-AUDIT-INTEGRITY',
        level: 3,
        category: 'Audit and history',
        requirementIds: ['FR-5.2', 'FR-5.3', 'NFR-8.5'],
        summary: 'Post-incident review DOM failed sequence ordering, semantic actor attribution, read-only, or scrubber invariants',
        expected: 'Monotonic seq, accurate actors (Incident Commander/Capt. Rao/Lead Nair/Hazmat Lead Joshi), 0 edit controls, scrubber updates time',
        observed: `count=${domEvents.length}, seqMonotonic=${seqMonotonic}, startActor="${startEvt?.actor}", closeActor="${closeEvt?.actor}", ackActor="${ackEvt?.actor}", medicMsgActor="${medicMsgEvt?.actor}", joined=[${Array.from(joinedActors).join(', ')}], editable=${reviewEditableCount}, scrubber=${beforeTime}->${afterTime}`,
        reproSteps: ['End incident and inspect rendered IncidentReviewPage DOM', 'Scrub timeline range input'],
        screenshotPath: shot,
        evidence: { domEvents: domEvents.slice(0, 30) },
      });
    } else {
      ctx.recordCheck(true);
    }
  } finally {
    await ownerContext.close().catch(() => undefined);
    await fireContext.close().catch(() => undefined);
    await medicContext.close().catch(() => undefined);
    await lateContext.close().catch(() => undefined);
    await outsiderContext.close().catch(() => undefined);
  }
}
