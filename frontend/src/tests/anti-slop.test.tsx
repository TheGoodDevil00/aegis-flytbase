import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const FRONTEND_ROOT = resolve(process.cwd());
const SRC_ROOT = resolve(FRONTEND_ROOT, 'src');
const INDEX_HTML = resolve(FRONTEND_ROOT, 'index.html');

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (entry === 'tests') continue;
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectFiles(full));
    else if (/\.(ts|tsx|css)$/.test(entry)) out.push(full);
  }
  return out;
}

describe('anti-slop UI & copy hygiene', () => {
  const files = [...collectFiles(SRC_ROOT), INDEX_HTML];

  it('contains zero emoji characters anywhere under frontend/src/ or index.html', () => {
    const emojiRe = /\p{Extended_Pictographic}/u;
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      if (emojiRe.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it('contains zero leaked PRD/meta spec strings in frontend/src/ or index.html', () => {
    const forbiddenRe =
      /FR-[1-5]\.\d|NFR-|\bG[1-6]\b|\bP[1-6]\b|Moment that matters|Starter kit|Bug injection|Simulated participant|Product Requirements|Hackathon|Assignment|Level [1-3]|control dashboard|§/i;
    const offenders: Array<{ file: string; match: string }> = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const m = forbiddenRe.exec(text);
      if (m) offenders.push({ file, match: m[0] });
    }
    expect(offenders).toEqual([]);
  });

  it('contains zero exclamation marks inside JSX text or UI heading/button labels', () => {
    const jsxExclamationRe = />[^<{}>]*[A-Za-z][^<{}>]*!</;
    const offenders: Array<{ file: string; match: string }> = [];
    for (const file of files) {
      if (!file.endsWith('.tsx') && !file.endsWith('.html')) continue;
      const text = readFileSync(file, 'utf8');
      const m = jsxExclamationRe.exec(text);
      if (m) offenders.push({ file, match: m[0] });
    }
    expect(offenders).toEqual([]);
  });

  it('contains zero gradient/blur/animation/purple/uppercase-h2/duplicate-:root slop in styles.css', () => {
    const css = readFileSync(join(SRC_ROOT, 'styles.css'), 'utf8');
    expect(css).not.toMatch(/linear-gradient\s*\(/i);
    expect(css).not.toMatch(/radial-gradient\s*\(/i);
    expect(css).not.toMatch(/conic-gradient\s*\(/i);
    expect(css).not.toMatch(/backdrop-filter\s*:\s*blur/i);
    expect(css).not.toMatch(/background-clip\s*:\s*text/i);
    expect(css).not.toMatch(/animate-pulse|animate-ping/i);
    expect(css).not.toMatch(/transition\s*:\s*all/i);
    expect(css).not.toMatch(/#c084fc|#a855f7|#8b5cf6/i);
    expect(css).not.toMatch(/(?:^|[}\s])h2\s*\{[^}]*text-transform\s*:\s*uppercase/i);
    const rootMatches = css.match(/(?:^|\n):root\s*\{/g) ?? [];
    expect(rootMatches).toHaveLength(1);
  });
});
