import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

const APP_URL = (process.env.APP_URL ?? 'http://localhost:4010').replace(/\/$/, '');
const API_URL = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const REPORTS_ROOT = join(process.cwd(), 'reports');

function parseMinutes(): number {
  const idx = process.argv.indexOf('--minutes');
  const raw = idx !== -1 ? Number(process.argv[idx + 1]) : 2;
  return Number.isFinite(raw) && raw > 0 ? Math.min(120, raw) : 2;
}

interface SoakSample {
  elapsedSec: number;
  jsHeapMB: number;
  domNodes: number;
  mapEntities: number;
}

async function main(): Promise<void> {
  const minutes = parseMinutes();
  const durationMs = Math.round(minutes * 60_000);
  const sampleEveryMs = 15_000;
  mkdirSync(REPORTS_ROOT, { recursive: true });

  await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' });
  await fetch(`${API_URL}/api/control/sim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  });

  const browser = await chromium.launch({
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });

  const samples: SoakSample[] = [];
  const pageErrors: string[] = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /start incident/i }).waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByRole('button', { name: /start incident/i }).click();
    await page.getByLabel(/incident title/i).fill(`Soak Test (${minutes}m)`);
    await page.getByRole('button', { name: /start incident/i }).last().click();
    await page.waitForURL(/\/incidents\/inc-/, { timeout: 15_000 });

    // Take off drone-1 so telemetry, FOV, and trails update continuously during soak
    await fetch(`${API_URL}/api/control/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'drone-1', type: 'takeoff' }),
    });

    const startMs = Date.now();
    let tick = 0;
    while (Date.now() - startMs < durationMs) {
      tick += 1;
      const metricsRes = (await cdp.send('Performance.getMetrics')) as { metrics: Array<{ name: string; value: number }> };
      const byName = new Map(metricsRes.metrics.map((m) => [m.name, m.value]));
      const jsHeapMB = Math.round(((byName.get('JSHeapUsedSize') ?? 0) / (1024 * 1024)) * 10) / 10;
      const domNodes = Math.round(byName.get('Nodes') ?? 0);
      const mapEntities = await page
        .evaluate(() => {
          const probe = (window as unknown as { __aegisMapProbe?: { listEntities(): unknown[] } }).__aegisMapProbe;
          return probe ? probe.listEntities().length : -1;
        })
        .catch(() => -1);

      samples.push({
        elapsedSec: Math.round((Date.now() - startMs) / 1000),
        jsHeapMB,
        domNodes,
        mapEntities,
      });

      // Inject periodic message activity so store and DOM stay active
      await page.getByLabel('Message text').fill(`Soak heartbeat #${tick}`).catch(() => undefined);
      await page.getByRole('button', { name: 'Send message' }).click().catch(() => undefined);

      const remaining = durationMs - (Date.now() - startMs);
      if (remaining > 0) await page.waitForTimeout(Math.min(sampleEveryMs, remaining));
    }

    await fetch(`${API_URL}/api/control/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'drone-1', type: 'land' }),
    }).catch(() => undefined);
  } finally {
    await browser.close();
  }

  const first = samples[0];
  const last = samples[samples.length - 1];
  const heapGrowthMB = first && last ? Math.round((last.jsHeapMB - first.jsHeapMB) * 10) / 10 : 0;
  const entityGrowth = first && last ? last.mapEntities - first.mapEntities : 0;
  const healthy = pageErrors.length === 0 && heapGrowthMB < 120 && entityGrowth < 25;

  const md = [
    '# Long-Running Soak & Leak Report',
    '',
    `- **Duration**: ${minutes} minute(s) (${samples.length} samples)`,
    `- **Verdict**: \`${healthy ? 'HEALTHY' : 'UNHEALTHY'}\``,
    `- **JS Heap**: ${first?.jsHeapMB ?? 0} MB -> ${last?.jsHeapMB ?? 0} MB (delta ${heapGrowthMB >= 0 ? '+' : ''}${heapGrowthMB} MB)`,
    `- **DOM Nodes**: ${first?.domNodes ?? 0} -> ${last?.domNodes ?? 0}`,
    `- **Cesium Entities**: ${first?.mapEntities ?? 0} -> ${last?.mapEntities ?? 0} (delta ${entityGrowth >= 0 ? '+' : ''}${entityGrowth})`,
    `- **Uncaught pageerrors**: ${pageErrors.length}`,
    '',
    '| Elapsed (s) | JS Heap (MB) | DOM Nodes | Map Entities |',
    '|---|---|---|---|',
    ...samples.map((s) => `| ${s.elapsedSec} | ${s.jsHeapMB} | ${s.domNodes} | ${s.mapEntities} |`),
    '',
  ].join('\n');

  const outPath = join(REPORTS_ROOT, 'soak-summary.md');
  writeFileSync(outPath, md, 'utf8');
  console.log(`\n${md}`);
  process.exitCode = healthy ? 0 : 1;
}

void main();
