import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { assertDroneFovRendered } from './probes/cesium-probe.js';
import { runMultiUserProbes } from './probes/multiuser-probe.js';
import {
  assertDroneTelemetryBinding,
  assertDynamicTelemetrySchema,
  assertTelemetryDelayAndOfflineFreshness,
} from './probes/telemetry-probe.js';
import { runVideoProbes } from './probes/video-probe.js';
import type { ProbeContext, ProbeViolation, QaReport } from './types.js';

const APP_URL = (process.env.APP_URL ?? 'http://localhost:4010').replace(/\/$/, '');
const API_URL = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const runId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const REPORT_DIR = process.env.REPORT_DIR ?? join(process.cwd(), 'reports', 'latest');

function renderMarkdown(report: QaReport): string {
  const lines: string[] = [
    `# AEGIS-QA Blind Verification Report (${report.runId})`,
    '',
    `- **Verdict**: \`${report.verdict}\``,
    `- **Checks passed**: ${report.checksPassed}/${report.checksRun}`,
    `- **Duration**: ${(report.durationMs / 1000).toFixed(1)}s`,
    `- **Target**: App \`${report.appUrl}\` · API \`${report.apiUrl}\``,
    '',
    '## Summary',
    '',
  ];

  if (report.violations.length === 0) {
    lines.push('All Level 1, Level 2, and Level 3 invariants passed with 0 violations.');
    return lines.join('\n') + '\n';
  }

  lines.push('| Level | Invariant | Category | Summary |');
  lines.push('|---|---|---|---|');
  for (const v of report.violations) {
    lines.push(`| L${v.level} | \`${v.invariantId}\` | ${v.category} | ${v.summary} |`);
  }

  lines.push('', '## Violation Details', '');
  for (const v of report.violations) {
    lines.push(`### ${v.invariantId} — ${v.summary}`);
    lines.push(`- **Level**: ${v.level} (${v.category})`);
    lines.push(`- **Requirements**: ${v.requirementIds.join(', ')}`);
    lines.push(`- **Expected**: ${v.expected}`);
    lines.push(`- **Observed**: ${v.observed}`);
    lines.push(`- **Repro steps**:`);
    v.reproSteps.forEach((step, idx) => lines.push(`  ${idx + 1}. ${step}`));
    if (v.screenshotPath) lines.push(`- **Screenshot**: \`${v.screenshotPath}\``);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

async function resetEnvironment(): Promise<void> {
  // Strictly blind: NEVER calls /api/dev/bugs.
  await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' }).catch(() => undefined);
  await fetch(`${API_URL}/api/control/custom-telemetry`, { method: 'DELETE' }).catch(() => undefined);
  await fetch(`${API_URL}/api/control/sim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'reset' }),
  }).catch(() => undefined);
  await fetch(`${API_URL}/api/control/sim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  }).catch(() => undefined);
  await fetch(`${API_URL}/api/control/video`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  }).catch(() => undefined);
}

async function main(): Promise<void> {
  mkdirSync(REPORT_DIR, { recursive: true });
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();

  const ctx: ProbeContext = {
    appUrl: APP_URL,
    apiUrl: API_URL,
    reportDir: REPORT_DIR,
    runId,
    violations: [],
    checksRun: 0,
    checksPassed: 0,
    recordCheck(passed: boolean, violation?: Omit<ProbeViolation, 'timestamp'>) {
      ctx.checksRun += 1;
      if (passed) {
        ctx.checksPassed += 1;
      } else if (violation) {
        ctx.violations.push({ ...violation, timestamp: new Date().toISOString() });
      }
    },
  };

  await resetEnvironment();

  const browser = await chromium.launch({
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });

  try {
    const { ownerPage } = await runMultiUserProbes(browser, ctx);
    await assertDroneTelemetryBinding(ownerPage, ctx);
    await assertDroneFovRendered(ownerPage, ctx, 'drone-1');
    await assertDynamicTelemetrySchema(ownerPage, ctx);
    await runVideoProbes(ownerPage, ctx);
    await assertTelemetryDelayAndOfflineFreshness(ownerPage, ctx);
  } catch (err) {
    ctx.recordCheck(false, {
      invariantId: 'INV-RUNNER-FATAL',
      level: 1,
      category: 'Harness execution',
      requirementIds: [],
      summary: `Runner encountered unexpected exception: ${(err as Error).message}`,
      expected: 'All probes complete cleanly',
      observed: (err as Error).stack ?? (err as Error).message,
      reproSteps: ['Run npm run verify against live stack'],
    });
  } finally {
    await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' }).catch(() => undefined);
    await browser.close();
  }

  const finishedMs = Date.now();
  const report: QaReport = {
    runId,
    startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
    appUrl: APP_URL,
    apiUrl: API_URL,
    verdict: ctx.violations.length === 0 ? 'HEALTHY' : 'UNHEALTHY',
    checksRun: ctx.checksRun,
    checksPassed: ctx.checksPassed,
    violations: ctx.violations,
  };

  writeFileSync(join(REPORT_DIR, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
  writeFileSync(join(REPORT_DIR, 'report.md'), renderMarkdown(report), 'utf8');

  console.log(`VERDICT: ${report.verdict} (${report.checksPassed}/${report.checksRun} checks passed, ${report.violations.length} violations)`);
  for (const v of report.violations) {
    console.log(`  - [L${v.level}] ${v.invariantId}: ${v.summary}`);
  }
  console.log(`Report written to ${REPORT_DIR}/report.md`);
  process.exitCode = report.verdict === 'HEALTHY' ? 0 : 1;
}

void main();
