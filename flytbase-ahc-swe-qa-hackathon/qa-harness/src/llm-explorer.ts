import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QaReport, SymbolicGuiSnapshot } from './types.js';

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const REPORT_DIR = process.env.REPORT_DIR ?? join(process.cwd(), 'reports', 'latest');

interface TriageResult {
  invariantId: string;
  classification: 'strong_catch' | 'needs_review' | 'likely_flake';
  rationale: string;
}

function summarizeReportToSymbols(report: QaReport): {
  verdict: string;
  checks: string;
  violations: Array<{ id: string; level: number; category: string; expected: string; observed: string }>;
} {
  return {
    verdict: report.verdict,
    checks: `${report.checksPassed}/${report.checksRun}`,
    violations: report.violations.map((v) => ({
      id: v.invariantId,
      level: v.level,
      category: v.category,
      expected: v.expected,
      observed: v.observed,
    })),
  };
}

async function callLlm(prompt: string): Promise<string | null> {
  if (OPENROUTER_API_KEY) {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${OPENROUTER_API_KEY}`,
      },
      body: JSON.stringify({
        model: process.env.OPENROUTER_MODEL ?? 'google/gemini-2.5-flash',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return json.choices?.[0]?.message?.content ?? null;
  }

  if (GEMINI_API_KEY) {
    const model = process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1 },
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    return json.candidates?.[0]?.content?.parts?.[0]?.text ?? null;
  }

  return null;
}

function deterministicFallbackTriage(report: QaReport): TriageResult[] {
  return report.violations.map((v) => {
    const deterministicIds = new Set([
      'INV-L1-UNIQUE-JOIN',
      'INV-L1-HONEST-ACK',
      'INV-L2-CESIUM-PROJECTION',
      'INV-VID-DRONE-SWITCH',
      'INV-VID-FREEZE-HONESTY',
      'INV-TELEM-DEVICE-BINDING',
      'INV-L3-SPATIAL-CONVERGENCE',
      'INV-L3-OFFLINE-RECOVERY',
      'INV-L3-AUDIT-INTEGRITY',
    ]);
    return {
      invariantId: v.invariantId,
      classification: deterministicIds.has(v.invariantId) ? 'strong_catch' : 'needs_review',
      rationale: deterministicIds.has(v.invariantId)
        ? `Deterministic perceptual/symbolic invariant mismatch: observed "${v.observed}" vs expected "${v.expected}".`
        : 'Requires manual inspection against target environment timing.',
    };
  });
}

export function buildCompactSnapshot(snapshot: SymbolicGuiSnapshot): string {
  return JSON.stringify(snapshot);
}

async function main(): Promise<void> {
  const reportPath = join(REPORT_DIR, 'report.json');
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as QaReport;
  const symbolic = summarizeReportToSymbols(report);

  let triageText: string | null = null;
  if (report.violations.length > 0 && (OPENROUTER_API_KEY || GEMINI_API_KEY)) {
    const prompt = [
      'You are triaging failures from a blind neurosymbolic E2E QA harness on a live drone incident dashboard.',
      'For each violation below, classify it as strong_catch, needs_review, or likely_flake, and propose 1 concise exploratory follow-up action.',
      'Symbolic report:',
      JSON.stringify(symbolic, null, 2),
    ].join('\n\n');
    triageText = await callLlm(prompt);
  }

  const out = triageText
    ? `# Neurosymbolic Triage & Exploration Notes\n\n${triageText}\n`
    : [
        '# Neurosymbolic Triage & Exploration Notes (Deterministic Mode)',
        '',
        ...(report.violations.length === 0
          ? ['No violations detected in baseline run.']
          : deterministicFallbackTriage(report).map(
              (t) => `- \`${t.invariantId}\` (**${t.classification}**): ${t.rationale}`,
            )),
        '',
        '_Set OPENROUTER_API_KEY or GEMINI_API_KEY to enable LLM-assisted exploratory test generation._',
        '',
      ].join('\n');

  const outPath = join(REPORT_DIR, 'triage.md');
  writeFileSync(outPath, out, 'utf8');
  console.log(out);
  console.log(`Triage written to ${outPath}`);
}

void main();
