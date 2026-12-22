import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QaReport } from './types.js';

const API_URL = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const APP_URL = (process.env.APP_URL ?? 'http://localhost:4010').replace(/\/$/, '');
const REPORTS_ROOT = join(process.cwd(), 'reports');

function parseRuns(): number {
  const idx = process.argv.indexOf('--runs');
  const raw = idx !== -1 ? Number(process.argv[idx + 1]) : 5;
  return Number.isFinite(raw) && raw >= 1 ? Math.min(50, Math.floor(raw)) : 5;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main(): Promise<void> {
  const runs = parseRuns();
  mkdirSync(REPORTS_ROOT, { recursive: true });

  // Ensure clean baseline (0 bugs active)
  const clearRes = await fetch(`${API_URL}/api/dev/bugs`, { method: 'DELETE' });
  if (!clearRes.ok) {
    throw new Error(`Failed to clear bugs before stability run: HTTP ${clearRes.status}`);
  }

  const results: Array<{ run: number; verdict: string; durationSec: number; violations: string[] }> = [];

  for (let i = 1; i <= runs; i++) {
    console.log(`\n=== STABILITY RUN [${i}/${runs}] ===`);
    const reportDir = join(REPORTS_ROOT, `stability-run-${i}`);
    mkdirSync(reportDir, { recursive: true });
    const proc = spawnSync('npx', ['tsx', 'src/runner.ts'], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env: { ...process.env, APP_URL, API_URL, REPORT_DIR: reportDir },
    });
    let report: QaReport | null = null;
    try {
      report = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as QaReport;
    } catch {
      report = null;
    }
    results.push({
      run: i,
      verdict: report?.verdict ?? (proc.status === 0 ? 'HEALTHY' : 'UNHEALTHY'),
      durationSec: report ? Math.round((report.durationMs / 1000) * 10) / 10 : 0,
      violations: report?.violations.map((v) => v.invariantId) ?? [],
    });
  }

  const passed = results.filter((r) => r.verdict === 'HEALTHY').length;
  const falseAlarms = runs - passed;
  const durations = results.map((r) => r.durationSec).sort((a, b) => a - b);

  const md = [
    '# Baseline Stability & False-Alarm Report',
    '',
    `- **Runs**: ${runs}`,
    `- **Pass rate**: ${passed}/${runs} (${((passed / runs) * 100).toFixed(1)}%)`,
    `- **False-alarm rate**: ${falseAlarms}/${runs} (${((falseAlarms / runs) * 100).toFixed(1)}%)`,
    `- **Duration spread**: min ${durations[0]?.toFixed(1) ?? 0}s · median ${percentile(durations, 50).toFixed(1)}s · p95 ${percentile(durations, 95).toFixed(1)}s · max ${durations[durations.length - 1]?.toFixed(1) ?? 0}s`,
    `- **Generated**: ${new Date().toISOString()}`,
    '',
    '| Run | Verdict | Duration | False-Alarm Violations |',
    '|---|---|---|---|',
    ...results.map((r) => `| #${r.run} | ${r.verdict} | ${r.durationSec.toFixed(1)}s | ${r.violations.join(', ') || '—'} |`),
    '',
  ].join('\n');

  const outPath = join(REPORTS_ROOT, 'stability-summary.md');
  writeFileSync(outPath, md, 'utf8');
  console.log(`\n${md}`);
  process.exitCode = falseAlarms === 0 ? 0 : 1;
}

void main();
