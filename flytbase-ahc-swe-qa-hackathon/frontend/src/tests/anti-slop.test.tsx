import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = resolve(process.cwd(), 'src');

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
  const files = collectFiles(SRC_ROOT);

  it('contains zero emoji characters anywhere under frontend/src/', () => {
    const emojiRe = /\p{Extended_Pictographic}/u;
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      if (emojiRe.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it('contains zero leaked PRD/meta spec strings in frontend/src/', () => {
    const forbiddenRe = /FR-[1-5]\.\d|NFR-|\bG[1-6]\b|\bP[1-6]\b|Moment that matters|Starter kit|Bug injection|Simulated participant|§/i;
    const offenders: Array<{ file: string; match: string }> = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const m = forbiddenRe.exec(text);
      if (m) offenders.push({ file, match: m[0] });
    }
    expect(offenders).toEqual([]);
  });

  it('contains zero linear-gradient, backdrop-filter blur, or infinite pulse animation slop in styles.css', () => {
    const css = readFileSync(join(SRC_ROOT, 'styles.css'), 'utf8');
    expect(css).not.toMatch(/linear-gradient\s*\(/i);
    expect(css).not.toMatch(/backdrop-filter\s*:\s*blur/i);
    expect(css).not.toMatch(/background-clip\s*:\s*text/i);
    expect(css).not.toMatch(/animate-pulse|animate-ping/i);
  });
});
