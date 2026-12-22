import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QaReport } from './types.js';

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const REPORT_DIR = process.env.REPORT_DIR ?? join(process.cwd(), 'reports', 'latest');

interface TriageResult {
  invariantId: string;
  classification: 'strong_catch' | 'needs_review' | 'likely_flake';
  rationale: string;
  followUp: string;
}

export function buildCompactSnapshot(report: QaReport): {
  verdict: string;
  checks: string;
  durationSec: number;
  violations: Array<{
    id: string;
    level: number;
    category: string;
    expected: string;
    observed: string;
    hasScreenshot: boolean;
    evidenceKeys: string[];
  }>;
} {
  return {
    verdict: report.verdict,
    checks: `${report.checksPassed}/${report.checksRun}`,
    durationSec: Math.round((report.durationMs / 1000) * 10) / 10,
    violations: report.violations.map((v) => ({
      id: v.invariantId,
      level: v.level,
      category: v.category,
      expected: v.expected,
      observed: v.observed,
      hasScreenshot: Boolean(v.screenshotPath),
      evidenceKeys: v.evidence ? Object.keys(v.evidence) : [],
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
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY,
      },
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
    const hasStructuredMismatch = Boolean(v.expected && v.observed && v.expected !== v.observed);
    const hasArtifact = Boolean(v.screenshotPath || (v.evidence && Object.keys(v.evidence).length > 0));
    const isRunnerError = /fatal|timeout|unreachable/i.test(v.summary);

    const classification: TriageResult['classification'] = isRunnerError
      ? 'likely_flake'
      : hasStructuredMismatch && hasArtifact
        ? 'strong_catch'
        : 'needs_review';

    const rationale = isRunnerError
      ? `Execution or timing error recorded on L${v.level} (${v.category}): "${v.observed.slice(0, 140)}".`
      : hasStructuredMismatch
        ? `L${v.level} symbolic mismatch in ${v.category}: observed "${v.observed.slice(0, 140)}" vs expected "${v.expected.slice(0, 140)}".`
        : 'Incomplete structured comparison; inspect raw report evidence.';

    const followUp = v.screenshotPath
      ? `Inspect ${v.screenshotPath} and re-run target ${v.category.toLowerCase()} scenario after fix.`
      : `Re-run verifier with targeted logging around L${v.level} ${v.category.toLowerCase()} step.`;

    return {
      invariantId: v.invariantId,
      classification,
      rationale,
      followUp,
    };
  });
}

async function main(): Promise<void> {
  const reportPath = join(REPORT_DIR, 'report.json');
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as QaReport;
  const symbolic = buildCompactSnapshot(report);

  let triageText: string | null = null;
  if (report.violations.length > 0 && (OPENROUTER_API_KEY || GEMINI_API_KEY)) {
    const prompt = [
      'You are acting as a Symbolic Failure Triage & Follow-Up Hypothesis Generator for a blind E2E QA harness on a live drone incident dashboard.',
      'For each violation below, classify it as strong_catch, needs_review, or likely_flake, and propose 1 concise follow-up hypothesis.',
      'Compact symbolic payload:',
      JSON.stringify(symbolic, null, 2),
    ].join('\n\n');
    triageText = await callLlm(prompt);
  }

  const out = triageText
    ? `# Symbolic Failure Triage & Follow-Up Hypothesis Generator\n\n${triageText}\n`
    : [
        '# Symbolic Failure Triage & Follow-Up Hypothesis Generator (Deterministic Mode)',
        '',
        ...(report.violations.length === 0
          ? ['No violations detected in report.']
          : deterministicFallbackTriage(report).map(
              (t) => `- \`${t.invariantId}\` (**${t.classification}**): ${t.rationale} Follow-up: ${t.followUp}`,
            )),
        '',
        '_Set OPENROUTER_API_KEY or GEMINI_API_KEY to enable LLM-assisted failure triage and follow-up hypotheses._',
        '',
      ].join('\n');

  const outPath = join(REPORT_DIR, 'triage.md');
  writeFileSync(outPath, out, 'utf8');
  console.log(out);
  console.log(`Triage written to ${outPath}`);
}

void main();
