import type { Page } from 'playwright';
import { haversineM, safeScreenshot, type ProbeContext, type SymbolicEntity } from '../types.js';

declare global {
  interface Window {
    __aegisMapProbe?: {
      isSettled(): boolean;
      listEntities(): SymbolicEntity[];
      projectDegreesToCanvas(lat: number, lon: number, height?: number): { x: number; y: number } | null;
      cameraState(): { lat: number; lon: number; height: number; headingDeg: number; pitchDeg: number };
    };
  }
}

export async function waitForCesiumSettled(page: Page, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let consecutive = 0;
  while (Date.now() < deadline) {
    const settled = await page
      .evaluate(() => {
        const probe = window.__aegisMapProbe;
        return probe ? probe.isSettled() : false;
      })
      .catch(() => false);
    if (settled) {
      consecutive += 1;
      if (consecutive >= 3) return true;
    } else {
      consecutive = 0;
    }
    await page.waitForTimeout(200);
  }
  return false;
}

export async function listMapEntities(page: Page): Promise<SymbolicEntity[]> {
  return page
    .evaluate(() => window.__aegisMapProbe?.listEntities() ?? [])
    .catch(() => []);
}

export async function assertCesiumCanvasRendered(page: Page, ctx: ProbeContext, label = 'cesium-canvas'): Promise<boolean> {
  const mapLocator = page.locator('[data-testid="map-canvas"]');
  const box = await mapLocator.boundingBox().catch(() => null);
  if (!box || box.width < 200 || box.height < 200) {
    const shot = await safeScreenshot(page, ctx.reportDir, `${label}-bbox-invalid`);
    ctx.recordCheck(false, {
      invariantId: 'INV-L2-CESIUM-CANVAS',
      level: 2,
      category: 'Map and geospatial',
      requirementIds: ['FR-2.1'],
      summary: 'Cesium map container collapsed or failed to render expected bounding box',
      expected: 'width >= 200 && height >= 200',
      observed: box ? `${Math.round(box.width)}x${Math.round(box.height)}` : 'null',
      reproSteps: ['Open incident room', 'Measure [data-testid="map-canvas"] boundingBox'],
      screenshotPath: shot,
    });
    return false;
  }

  let pngBytes = 0;
  try {
    const buf = await mapLocator.screenshot({ timeout: 10_000 });
    pngBytes = buf.byteLength;
  } catch (err) {
    const shot = await safeScreenshot(page, ctx.reportDir, `${label}-capture-err`);
    ctx.recordCheck(false, {
      invariantId: 'INV-L2-CESIUM-CANVAS',
      level: 2,
      category: 'Map and geospatial',
      requirementIds: ['FR-2.1'],
      summary: `Failed to capture Cesium WebGL canvas screenshot: ${(err as Error).message}`,
      expected: 'Non-empty PNG buffer > 8192 bytes',
      observed: 'screenshot error',
      reproSteps: ['Open incident room', 'Capture [data-testid="map-canvas"] screenshot'],
      screenshotPath: shot,
    });
    return false;
  }

  if (pngBytes <= 8_192) {
    const shot = await safeScreenshot(page, ctx.reportDir, `${label}-blank`);
    ctx.recordCheck(false, {
      invariantId: 'INV-L2-CESIUM-CANVAS',
      level: 2,
      category: 'Map and geospatial',
      requirementIds: ['FR-2.1'],
      summary: 'Cesium map canvas appears blank or single-color (PNG entropy too low)',
      expected: 'PNG byte size > 8192 bytes',
      observed: `${pngBytes} bytes`,
      reproSteps: ['Open incident room', 'Capture [data-testid="map-canvas"] screenshot and check PNG size'],
      screenshotPath: shot,
    });
    return false;
  }

  ctx.recordCheck(true);
  return true;
}

export async function assertEntityGeospatialTruth(
  page: Page,
  ctx: ProbeContext,
  entityId: string,
  expectedLat: number,
  expectedLon: number,
  maxErrorMeters = 25,
  invariantId = 'INV-L2-CESIUM-PROJECTION',
): Promise<boolean> {
  const result = await page.evaluate(
    ({ id, lat, lon }) => {
      const probe = window.__aegisMapProbe;
      if (!probe) return { ok: false, reason: 'probe_missing' as const };
      const entities = probe.listEntities();
      const target = entities.find((e) => e.id === id);
      if (!target) return { ok: false, reason: 'entity_missing' as const, entityIds: entities.map((e) => e.id) };
      const expectedCanvas = probe.projectDegreesToCanvas(lat, lon, target.cartographic?.height ?? 0);
      return { ok: true, target, expectedCanvas };
    },
    { id: entityId, lat: expectedLat, lon: expectedLon },
  );

  if (!result.ok || !('target' in result) || !result.target) {
    const shot = await safeScreenshot(page, ctx.reportDir, `cesium-missing-${entityId}`);
    ctx.recordCheck(false, {
      invariantId,
      level: 2,
      category: 'Map and geospatial',
      requirementIds: ['FR-2.4', 'FR-4.3'],
      summary: `Map entity ${entityId} not found in Cesium scene graph`,
      expected: `Entity ${entityId} rendered at (${expectedLat.toFixed(5)}, ${expectedLon.toFixed(5)})`,
      observed: result.reason ?? 'unknown',
      reproSteps: ['Open incident room', `Verify map entity ${entityId} is projected in Cesium scene`],
      screenshotPath: shot,
    });
    return false;
  }

  const carto = result.target.cartographic;
  const distM = carto ? haversineM(carto.latitude, carto.longitude, expectedLat, expectedLon) : Infinity;
  const cXY = result.target.canvasXY;
  const eXY = result.expectedCanvas;
  const pxDelta = cXY && eXY ? Math.hypot(cXY.x - eXY.x, cXY.y - eXY.y) : Infinity;

  const passed = cXY !== null && eXY !== null && distM <= maxErrorMeters && pxDelta <= 4;
  if (!passed) {
    const shot = await safeScreenshot(page, ctx.reportDir, `cesium-offset-${entityId}`);
    ctx.recordCheck(false, {
      invariantId,
      level: 2,
      category: 'Map and geospatial',
      requirementIds: ['FR-2.4', 'FR-4.3'],
      summary: `Entity ${entityId} rendered off-screen or ${Number.isFinite(distM) ? Math.round(distM) : 'unknown'}m away from expected geospatial truth`,
      expected: `On-screen (cXY!=null, eXY!=null), within ${maxErrorMeters}m and <=4px of (${expectedLat.toFixed(5)}, ${expectedLon.toFixed(5)})`,
      observed: `Rendered at (${carto?.latitude.toFixed(5)}, ${carto?.longitude.toFixed(5)}), error ${Number.isFinite(distM) ? Math.round(distM) : 'inf'}m / ${Number.isFinite(pxDelta) ? Math.round(pxDelta) : 'inf'}px, cXY=${JSON.stringify(cXY)}, eXY=${JSON.stringify(eXY)}`,
      reproSteps: [
        'Open incident room with spatial annotation',
        'Read rendered cartographic & screen coordinates via window.__aegisMapProbe',
        'Compare against expected coordinates with Haversine distance and pixel delta',
      ],
      screenshotPath: shot,
      evidence: { entityId, distM: Math.round(distM), pxDelta: Number.isFinite(pxDelta) ? Math.round(pxDelta) : null, expectedLat, expectedLon, rendered: carto, cXY, eXY },
    });
    return false;
  }

  ctx.recordCheck(true);
  return true;
}

export async function assertDroneFovRendered(page: Page, ctx: ProbeContext, droneId: string): Promise<boolean> {
  const entities = await listMapEntities(page);
  const fovEntity = entities.find((e) => e.id === `fov:${droneId}` && e.shown);
  if (!fovEntity) {
    const shot = await safeScreenshot(page, ctx.reportDir, `cesium-fov-${droneId}`);
    ctx.recordCheck(false, {
      invariantId: 'INV-L2-CESIUM-FOV',
      level: 2,
      category: 'Map and geospatial',
      requirementIds: ['FR-2.3'],
      summary: `Camera FOV ground wedge missing for airborne drone ${droneId}`,
      expected: `Entity fov:${droneId} visible while airborne`,
      observed: 'Entity missing or hidden',
      reproSteps: [`Command ${droneId} takeoff`, 'Wait for altitude > 5m', `Check window.__aegisMapProbe.listEntities() for fov:${droneId}`],
      screenshotPath: shot,
    });
    return false;
  }
  ctx.recordCheck(true);
  return true;
}
