import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';

const APP_URL = (process.env.APP_URL ?? 'http://localhost:4010').replace(/\/$/, '');
const API_URL = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const REPORT_DIR = process.env.REPORT_DIR ?? join(process.cwd(), 'reports', 'explorer');

const DEFAULT_GOAL =
  'Start a new incident from Cockpit using only visible controls, verify drone freshness indicators respond honestly when telemetry is delayed, and check for console/accessibility issues.';

interface ExplorerStepLog {
  step: number;
  action: string;
  target: string;
  outcome: string;
}

interface ExplorerFinding {
  severity: 'high' | 'medium' | 'info';
  summary: string;
  evidence: string;
  suggestedInvariant: string;
}

interface LlmAction {
  type: 'click_button' | 'fill_label' | 'inject_fault' | 'clear_fault' | 'record_finding' | 'finish';
  name?: string;
  value?: string;
  faultKind?: 'socket-delay' | 'video-freeze' | 'sim-offline';
  finding?: ExplorerFinding;
  reason?: string;
}

function parseArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

async function captureSemanticSnapshot(page: Page): Promise<string> {
  // Strictly semantic observation: ARIA roles, accessible names, status badges, and visible headings (zero data-testid).
  const snap = await page.evaluate(() => {
    const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
      .map((h) => (h.textContent ?? '').trim())
      .filter(Boolean)
      .slice(0, 8);
    const buttons = Array.from(document.querySelectorAll('button'))
      .filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !b.disabled;
      })
      .map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 50))
      .filter(Boolean)
      .slice(0, 20);
    const inputs = Array.from(document.querySelectorAll('input, select, textarea'))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .map((el) => {
        const id = el.getAttribute('id');
        const lbl = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`)?.textContent?.trim() : '';
        return (el.getAttribute('aria-label') || lbl || el.getAttribute('placeholder') || el.tagName).trim().slice(0, 45);
      })
      .slice(0, 12);
    const statuses = Array.from(document.querySelectorAll('[role="status"], [role="alert"]'))
      .map((s) => (s.getAttribute('aria-label') || s.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60))
      .filter(Boolean)
      .slice(0, 10);
    return {
      url: location.pathname,
      headings,
      buttons,
      inputs,
      statuses,
    };
  });
  return JSON.stringify(snap, null, 2);
}

async function askLlmNextAction(goal: string, snapshot: string, history: ExplorerStepLog[], remaining: number): Promise<LlmAction | null> {
  const prompt = [
    'You are a budgeted browser QA explorer testing a live drone incident dashboard.',
    `Goal: ${goal}`,
    `Steps remaining: ${remaining}`,
    'Choose ONE next JSON action (no markdown fences) from:',
    '- {"type":"click_button","name":"exact button text or aria-label","reason":"..."}',
    '- {"type":"fill_label","name":"label or placeholder","value":"text","reason":"..."}',
    '- {"type":"inject_fault","faultKind":"socket-delay"|"video-freeze"|"sim-offline","reason":"..."}',
    '- {"type":"clear_fault","reason":"..."}',
    '- {"type":"record_finding","finding":{"severity":"high"|"medium"|"info","summary":"...","evidence":"...","suggestedInvariant":"..."}}',
    '- {"type":"finish","reason":"..."}',
    `Recent steps: ${JSON.stringify(history.slice(-5))}`,
    `Current semantic accessibility snapshot:\n${snapshot}`,
  ].join('\n\n');

  try {
    let raw: string | null = null;
    if (OPENROUTER_API_KEY) {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${OPENROUTER_API_KEY}` },
        body: JSON.stringify({
          model: process.env.OPENROUTER_MODEL ?? 'google/gemini-2.5-flash',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.1,
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        raw = json.choices?.[0]?.message?.content ?? null;
      }
    } else if (GEMINI_API_KEY) {
      const model = process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.1 } }),
      });
      if (res.ok) {
        const json = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        raw = json.candidates?.[0]?.content?.parts?.[0]?.text ?? null;
      }
    }
    if (!raw) return null;
    const match = raw.match(/\{[\s\S]*\}/);
    return match ? (JSON.parse(match[0]) as LlmAction) : null;
  } catch {
    return null;
  }
}

async function runDeterministicSemanticWalk(
  page: Page,
  steps: ExplorerStepLog[],
  findings: ExplorerFinding[],
): Promise<void> {
  // Zero data-testid selectors: drives the live UI strictly through accessible roles, labels, and status semantics.
  await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /start incident/i }).waitFor({ state: 'visible', timeout: 15_000 });
  steps.push({ step: 1, action: 'open', target: APP_URL, outcome: 'Cockpit loaded with Start incident button visible' });

  await page.getByRole('button', { name: /start incident/i }).click();
  await page.getByLabel(/incident title/i).fill('Explorer Drill: Tank 3 Leak');
  await page.getByRole('button', { name: /start incident/i }).last().click();
  await page.waitForURL(/\/incidents\/inc-/, { timeout: 15_000 });
  steps.push({ step: 2, action: 'create_incident', target: 'role=button "Start incident"', outcome: `Entered ${page.url()}` });

  const statusTextsBefore = await page.getByRole('status').allInnerTexts().catch(() => []);
  steps.push({ step: 3, action: 'observe_status', target: 'role=status', outcome: `Statuses: ${statusTextsBefore.join(' | ').slice(0, 120)}` });

  // Inject socket-delay fault and observe whether role="status" reflects degradation honestly
  await fetch(`${API_URL}/api/control/fault`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'socket-delay', value: 2200 }),
  });
  await page.waitForTimeout(3500);
  const statusDuringFault = await page.getByRole('status').allInnerTexts().catch(() => []);
  steps.push({ step: 4, action: 'inject_fault', target: 'socket-delay 2200ms', outcome: `Statuses: ${statusDuringFault.join(' | ').slice(0, 120)}` });

  const anyDegraded = statusDuringFault.some((t) => /delayed|stale|disconnected/i.test(t));
  if (!anyDegraded) {
    findings.push({
      severity: 'high',
      summary: 'No accessible status indicator degraded during a 2.2s socket-delay fault',
      evidence: `Observed role="status" texts: ${JSON.stringify(statusDuringFault)}`,
      suggestedInvariant: 'Assert at least one role="status" indicator leaves "Live" within 4s of socket-delay >= 2000ms.',
    });
  }

  await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' });
  await page.waitForTimeout(2000);
  steps.push({ step: 5, action: 'clear_fault', target: 'DELETE /api/control/fault', outcome: 'Cleared injected fault' });

  // Verify user can post an update using accessible labels alone
  await page.getByLabel('Message text').fill('Explorer check: perimeter visibility confirmed');
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.waitForTimeout(600);
  const msgVisible = await page.getByText('Explorer check: perimeter visibility confirmed').isVisible().catch(() => false);
  steps.push({ step: 6, action: 'send_message', target: 'label="Message text" + button="Send message"', outcome: `visible=${msgVisible}` });
  if (!msgVisible) {
    findings.push({
      severity: 'high',
      summary: 'Message sent via accessible controls did not appear in incident feed',
      evidence: 'getByText("Explorer check: perimeter visibility confirmed").isVisible() === false',
      suggestedInvariant: 'Assert message sent via accessible controls renders in feed within 2s.',
    });
  }
}

async function main(): Promise<void> {
  mkdirSync(REPORT_DIR, { recursive: true });
  const goal = parseArg('--goal', DEFAULT_GOAL);
  const maxSteps = Math.max(1, Math.min(20, Number(parseArg('--max-steps', '10')) || 10));
  const useLlm = Boolean(OPENROUTER_API_KEY || GEMINI_API_KEY);

  const steps: ExplorerStepLog[] = [];
  const findings: ExplorerFinding[] = [];
  const consoleErrors: string[] = [];

  const browser = await chromium.launch({
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));

    if (!useLlm) {
      await runDeterministicSemanticWalk(page, steps, findings);
    } else {
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1500);
      for (let step = 1; step <= maxSteps; step++) {
        const snap = await captureSemanticSnapshot(page);
        const action = await askLlmNextAction(goal, snap, steps, maxSteps - step + 1);
        if (!action || action.type === 'finish') {
          steps.push({ step, action: 'finish', target: 'session', outcome: action?.reason ?? 'Explorer finished' });
          break;
        }
        try {
          if (action.type === 'click_button' && action.name) {
            await page.getByRole('button', { name: action.name }).first().click({ timeout: 5000 });
            await page.waitForTimeout(700);
            steps.push({ step, action: 'click_button', target: action.name, outcome: `ok (${page.url()})` });
          } else if (action.type === 'fill_label' && action.name) {
            const loc = page.getByLabel(action.name).or(page.getByPlaceholder(action.name)).first();
            await loc.fill(action.value ?? '', { timeout: 5000 });
            steps.push({ step, action: 'fill_label', target: action.name, outcome: `filled "${action.value ?? ''}"` });
          } else if (action.type === 'inject_fault' && action.faultKind) {
            const body = action.faultKind === 'socket-delay' ? { kind: 'socket-delay', value: 2200 } : { kind: action.faultKind, deviceId: 'drone-1', seconds: 8 };
            await fetch(`${API_URL}/api/control/fault`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            });
            await page.waitForTimeout(3000);
            steps.push({ step, action: 'inject_fault', target: action.faultKind, outcome: 'injected and waited 3s' });
          } else if (action.type === 'clear_fault') {
            await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' });
            await page.waitForTimeout(1500);
            steps.push({ step, action: 'clear_fault', target: 'all', outcome: 'cleared' });
          } else if (action.type === 'record_finding' && action.finding) {
            findings.push(action.finding);
            steps.push({ step, action: 'record_finding', target: action.finding.severity, outcome: action.finding.summary });
          }
        } catch (err) {
          steps.push({ step, action: action.type, target: action.name ?? '', outcome: `error: ${(err as Error).message.slice(0, 120)}` });
        }
      }
    }

    if (consoleErrors.length > 0) {
      findings.push({
        severity: 'high',
        summary: `Explorer triggered ${consoleErrors.length} uncaught pageerror(s)`,
        evidence: consoleErrors.slice(0, 5).join(' | '),
        suggestedInvariant: 'Reproduce step sequence in deterministic harness under INV-L1-ZERO-RUNTIME-ERRORS.',
      });
    }
  } finally {
    await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' }).catch(() => undefined);
    await browser.close();
  }

  const md = [
    '# Budgeted Goal-Driven Browser Explorer Report',
    '',
    `- **Mode**: ${useLlm ? 'LLM-guided (accessibility snapshot loop)' : 'Deterministic semantic accessibility walker (zero data-testid)'}`,
    `- **Goal**: ${goal}`,
    `- **Steps executed**: ${steps.length}/${maxSteps}`,
    `- **Findings**: ${findings.length}`,
    '',
    '## Step Trace',
    '',
    '| # | Action | Target | Outcome |',
    '|---|---|---|---|',
    ...steps.map((s) => `| ${s.step} | \`${s.action}\` | ${s.target} | ${s.outcome} |`),
    '',
    '## Discovered Findings & Candidate Deterministic Checks',
    '',
    ...(findings.length === 0
      ? ['No anomalies discovered within step budget.']
      : findings.map(
          (f) => `- **[${f.severity.toUpperCase()}]** ${f.summary}\n  - Evidence: ${f.evidence}\n  - Candidate deterministic check: ${f.suggestedInvariant}`,
        )),
    '',
  ].join('\n');

  const outPath = join(REPORT_DIR, 'explorer-report.md');
  writeFileSync(outPath, md, 'utf8');
  console.log(md);
  console.log(`Explorer report written to ${outPath}`);
  process.exitCode = findings.some((f) => f.severity === 'high') ? 1 : 0;
}

void main();
