import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QaReport } from './types.js';

const API_URL = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const APP_URL = (process.env.APP_URL ?? 'http://localhost:4010').replace(/\/$/, '');
const REPORTS_ROOT = join(process.cwd(), 'reports');

const BUG_IDS = [
  'BUG-L1-DOUBLE-JOIN',
  'BUG-L1-OPTIMISTIC-ACK-LIE',
  'BUG-L2-MAP-DATUM-DRIFT',
  'BUG-L2-VIDEO-SWITCH-STUCK',
  'BUG-L2-FROZEN-LOOKS-LIVE',
  'BUG-L2-TELEM-STALE-CLOSURE',
  'BUG-L3-MARKER-FANOUT-DUP',
  'BUG-L3-RECONNECT-LOST-OUTBOX',
  'BUG-L3-DIRECT-MSG-LEAK',
  'BUG-L3-CLOSED-SOCKET-LEAK',
  'BUG-L3-LATE-JOIN-STALE-ZONE',
] as const;

interface MatrixRow {
  label: string;
  expected: 'HEALTHY' | 'UNHEALTHY';
  observed: 'HEALTHY' | 'UNHEALTHY';
  pass: boolean;
  caughtBy: string[];
  durationSec: number;
  reportDir: string;
}

async function fetchBugsOk(init?: RequestInit): Promise<void> {
  const res = await fetch(`${API_URL}/api/dev/bugs`, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`/api/dev/bugs ${init?.method ?? 'GET'} failed with HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
}

function runBlindVerifier(subdir: string): { exitCode: number; report: QaReport | null; reportDir: string } {
  const reportDir = join(REPORTS_ROOT, subdir);
  mkdirSync(reportDir, { recursive: true });
  const proc = spawnSync('npx', ['tsx', 'src/runner.ts'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      APP_URL,
      API_URL,
      REPORT_DIR: reportDir,
    },
  });
  let report: QaReport | null = null;
  try {
    report = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as QaReport;
  } catch {
    report = null;
  }
  return { exitCode: proc.status ?? 1, report, reportDir };
}

async function main(): Promise<void> {
  mkdirSync(REPORTS_ROOT, { recursive: true });
  const rows: MatrixRow[] = [];

  try {
    // 1. Clean baseline (0 bugs)
    console.log(`\n=== MATRIX [0/${BUG_IDS.length}] CLEAN BASELINE ===`);
    await fetchBugsOk({ method: 'DELETE' });
    const baseRes = runBlindVerifier('matrix-baseline');
    const baseObs = baseRes.report?.verdict ?? (baseRes.exitCode === 0 ? 'HEALTHY' : 'UNHEALTHY');
    rows.push({
      label: 'BASELINE (0 bugs)',
      expected: 'HEALTHY',
      observed: baseObs,
      pass: baseObs === 'HEALTHY' && baseRes.exitCode === 0,
      caughtBy: baseRes.report?.violations.map((v) => v.invariantId) ?? [],
      durationSec: baseRes.report ? Math.round((baseRes.report.durationMs / 1000) * 10) / 10 : 0,
      reportDir: baseRes.reportDir,
    });

    // 2. Toggle each bug one at a time; judge purely by blind verdict + non-fatal violation(s)
    for (let i = 0; i < BUG_IDS.length; i++) {
      const bugId = BUG_IDS[i];
      console.log(`\n=== MATRIX [${i + 1}/${BUG_IDS.length}] ${bugId} ===`);
      await fetchBugsOk({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ active: [bugId] }),
      });
      const res = runBlindVerifier(`matrix-${bugId.toLowerCase()}`);
      const caughtBy = res.report?.violations.map((v) => v.invariantId) ?? [];
      const hasFatal = caughtBy.includes('INV-RUNNER-FATAL');
      const obs = res.report?.verdict ?? (res.exitCode === 0 ? 'HEALTHY' : 'UNHEALTHY');
      rows.push({
        label: bugId,
        expected: 'UNHEALTHY',
        observed: obs,
        pass: obs === 'UNHEALTHY' && res.exitCode === 1 && !hasFatal && caughtBy.length > 0,
        caughtBy,
        durationSec: res.report ? Math.round((res.report.durationMs / 1000) * 10) / 10 : 0,
        reportDir: res.reportDir,
      });
    }
  } finally {
    // Always restore clean baseline even on errors/abort
    await fetch(`${API_URL}/api/dev/bugs`, { method: 'DELETE' }).catch(() => undefined);
  }

  const passed = rows.filter((r) => r.pass).length;
  const md = [
    '# AEGIS-QA Blind Catch Matrix',
    '',
    `- **Score**: **${passed}/${rows.length}** (baseline healthy + ${BUG_IDS.length} single-cause bugs)`,
    `- **Generated**: ${new Date().toISOString()}`,
    '',
    '| Scenario | Expected | Observed | Duration | Result | Caught By Invariant(s) |',
    '|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| \`${r.label}\` | ${r.expected} | ${r.observed} | ${r.durationSec.toFixed(1)}s | ${r.pass ? 'PASS' : 'FAIL'} | ${r.caughtBy.map((c) => `\`${c}\``).join(', ') || '—'} |`,
    ),
    '',
  ].join('\n');

  writeFileSync(join(REPORTS_ROOT, 'matrix-summary.md'), md, 'utf8');
  console.log(`\n${md}`);
  process.exitCode = passed === rows.length ? 0 : 1;
}

void main();
