import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { runMultiUserAndRoomProbes } from './probes/multiuser-probe.js';
import type { ExpectedFaultKind, ProbeContext, ProbeViolation, QaReport } from './types.js';

const APP_URL = (process.env.APP_URL ?? 'http://localhost:4010').replace(/\/$/, '');
const API_URL = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const runId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const LATEST_DIR = join(process.cwd(), 'reports', 'latest');
const REPORT_DIR = process.env.REPORT_DIR ?? join(process.cwd(), 'reports', runId);

interface RuntimeErrorRecord {
  label: string;
  kind: 'pageerror' | 'console.error';
  text: string;
}

/**
 * Only ignore errors that match an actively-injected fault window,
 * plus third-party map tile cancellation noise (external tile CDNs in headless mode).
 * Unexpected 500s, 403/410s, or unprovoked WHEP/WebRTC errors FAIL the run.
 */
function isExpectedConsoleError(text: string, activeWindows: Set<ExpectedFaultKind>): boolean {
  // Third-party tile CDN abort/render cancellation in headless SwiftShader
  if (/tile.*abort|An error occurred while rendering.*Imagery|openstreetmap\.org|googleapis\.com/i.test(text)) {
    return true;
  }
  if (activeWindows.has('video-fault')) {
    if (/WHEP|WebRTC|ICE|8889|Failed to load resource.*(404|502|503|504)|ERR_CONNECTION_REFUSED|ERR_ABORTED/i.test(text)) {
      return true;
    }
  }
  if (activeWindows.has('offline-client')) {
    if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_FAILED|Failed to fetch|net::ERR_/i.test(text)) {
      return true;
    }
  }
  if (activeWindows.has('expected-auth-denial')) {
    if (/Failed to load resource.*(401|403|410)/i.test(text)) {
      return true;
    }
  }
  return false;
}

async function fetchControlOk(url: string, init?: RequestInit): Promise<void> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Control API ${init?.method ?? 'GET'} ${url} failed with HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
}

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
  await fetchControlOk(`${API_URL}/api/control/fault`, { method: 'DELETE' });
  await fetchControlOk(`${API_URL}/api/control/custom-telemetry`, { method: 'DELETE' });
  await fetchControlOk(`${API_URL}/api/control/sim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'reset' }),
  });
  await fetchControlOk(`${API_URL}/api/control/sim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  });
  await fetchControlOk(`${API_URL}/api/control/video`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start' }),
  });
}

async function main(): Promise<void> {
  mkdirSync(REPORT_DIR, { recursive: true });
  mkdirSync(LATEST_DIR, { recursive: true });
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();

  const runtimeErrors: RuntimeErrorRecord[] = [];
  const activeFaultWindows = new Map<ExpectedFaultKind, number>();
  const activeWindowSet = (): Set<ExpectedFaultKind> => {
    const s = new Set<ExpectedFaultKind>();
    for (const [k, count] of activeFaultWindows.entries()) {
      if (count > 0) s.add(k);
    }
    return s;
  };

  const attachErrorListeners = (page: Page, label: string) => {
    page.on('pageerror', (err) => {
      runtimeErrors.push({
        label,
        kind: 'pageerror',
        text: err.stack ?? err.message,
      });
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const locUrl = msg.location()?.url ?? '';
      const text = locUrl ? `${msg.text()} [${locUrl}]` : msg.text();
      if (!isExpectedConsoleError(text, activeWindowSet())) {
        runtimeErrors.push({
          label,
          kind: 'console.error',
          text,
        });
      }
    });
  };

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
    async withExpectedFault<T>(kind: ExpectedFaultKind, fn: () => Promise<T>): Promise<T> {
      activeFaultWindows.set(kind, (activeFaultWindows.get(kind) ?? 0) + 1);
      try {
        return await fn();
      } finally {
        const next = (activeFaultWindows.get(kind) ?? 1) - 1;
        if (next <= 0) activeFaultWindows.delete(kind);
        else activeFaultWindows.set(kind, next);
      }
    },
  };

  await resetEnvironment();

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--disable-dev-shm-usage',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  try {
    await runMultiUserAndRoomProbes(browser, ctx, attachErrorListeners);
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

  // Global uncaught runtime & unexpected console error gate (INV-L1-ZERO-RUNTIME-ERRORS)
  if (runtimeErrors.length > 0) {
    ctx.recordCheck(false, {
      invariantId: 'INV-L1-ZERO-RUNTIME-ERRORS',
      level: 1,
      category: 'Runtime stability',
      requirementIds: ['NFR-8.1'],
      summary: `Captured ${runtimeErrors.length} unexpected runtime/console error(s) outside active fault windows`,
      expected: '0 uncaught pageerror or unexpected console.error events across all browser contexts',
      observed: runtimeErrors.slice(0, 6).map((e) => `[${e.label} ${e.kind}] ${e.text.slice(0, 200)}`).join(' | '),
      reproSteps: ['Run npm run verify against live stack', 'Inspect browser pageerror and unexpected console.error logs'],
      evidence: { runtimeErrors },
    });
  } else {
    ctx.recordCheck(true);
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

  const jsonPath = join(REPORT_DIR, 'report.json');
  const mdPath = join(REPORT_DIR, 'report.md');
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  writeFileSync(mdPath, renderMarkdown(report), 'utf8');
  if (REPORT_DIR !== LATEST_DIR) {
    copyFileSync(jsonPath, join(LATEST_DIR, 'report.json'));
    copyFileSync(mdPath, join(LATEST_DIR, 'report.md'));
  }

  console.log(`VERDICT: ${report.verdict} (${report.checksPassed}/${report.checksRun} checks passed, ${report.violations.length} violations)`);
  if (runtimeErrors.length > 0) {
    console.log(`Runtime warnings/errors observed (${runtimeErrors.length}):`);
    for (const e of runtimeErrors.slice(0, 10)) {
      console.log(`  [${e.label}] ${e.kind}: ${e.text.slice(0, 200)}`);
    }
  }
  for (const v of report.violations) {
    console.log(`  - [L${v.level}] ${v.invariantId}: ${v.summary}`);
  }
  console.log(`Report written to ${REPORT_DIR}/report.md`);
  process.exitCode = report.verdict === 'HEALTHY' ? 0 : 1;
}

void main();
