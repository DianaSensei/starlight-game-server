import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The checks of CONVENTIONS.md marked "(test)". Same rules in starlight-world and starlight-game-server; only the
 * settings below differ between the two repos.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
/** Folders whose source is checked. */
const SOURCE_DIRS: string[] = ['packages', 'apps'];
/** Rules code that the server runs too: no Math.random() or Date.now() (randomness and time are passed in). */
const PURE_DIRS: string[] = ['packages/server-core/src'];
/** Files in PURE_DIRS allowed to call Math.random(): the one place that wraps it for offline-only use. */
const RANDOM_ALLOWED: string[] = [];
/** Command-line programs that print to the terminal. */
const CONSOLE_LOG_ALLOWED: string[] = ['apps/server/src/host.ts', 'apps/server/src/bots.ts', 'apps/server/src/partyHost.ts'];
/** Files already over MAX_LINES when the rule was set: to be split over time, not grown. */
const BIG_FILES: string[] = [];
const MAX_LINES = 800;

const toPosix = (p: string) => p.split(sep).join('/');
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}
const files = SOURCE_DIRS.flatMap((d) => walk(join(ROOT, d))).map((abs) => ({ abs, rel: toPosix(relative(ROOT, abs)), text: readFileSync(abs, 'utf8') }));
/** Code lines only: comment lines are skipped, so prose like "any zone" or "no Date.now()" does not count. */
const codeLines = (text: string) =>
  text
    .split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => !/^\s*(\/\/|\/\*|\*)/.test(line));
const hits = (re: RegExp, only: (rel: string) => boolean = () => true) =>
  files.filter((f) => only(f.rel)).flatMap((f) => codeLines(f.text).filter(({ line }) => re.test(line)).map(({ line, n }) => `${f.rel}:${n}: ${line.trim()}`));

describe('coding conventions (CONVENTIONS.md)', () => {
  it('finds the source it checks', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it('uses no `any` outside tests', () => {
    expect(hits(/(:\s*any\b|\bas any\b|<any>|\bany\[\])/)).toEqual([]);
  });

  it('uses no @ts-ignore', () => {
    expect(hits(/@ts-ignore/)).toEqual([]);
  });

  it('uses no enum', () => {
    expect(hits(/^\s*(export\s+)?(declare\s+)?(const\s+)?enum\s/)).toEqual([]);
  });

  it('exports by name, except entry, config and declaration files', () => {
    expect(hits(/^\s*export\s+default\b/, (rel) => !/(^|\/)entry\.tsx$|\.config\.ts$|\.d\.ts$/.test(rel))).toEqual([]);
  });

  it('logs with console.log only in command-line programs', () => {
    expect(hits(/\bconsole\.log\(/, (rel) => !CONSOLE_LOG_ALLOWED.includes(rel))).toEqual([]);
  });

  it('keeps rules code free of Math.random() and Date.now()', () => {
    const pure = (rel: string) => PURE_DIRS.some((d) => rel.startsWith(d + '/'));
    expect(hits(/\bMath\.random\(/, (rel) => pure(rel) && !RANDOM_ALLOWED.includes(rel))).toEqual([]);
    expect(hits(/\bDate\.now\(/, pure)).toEqual([]);
  });

  it('imports another package by its alias, never by a relative path', () => {
    const owner = (rel: string) => rel.split('/').slice(0, 2).join('/'); // e.g. packages/sim
    const bad = files.flatMap((f) =>
      [...f.text.matchAll(/(?:from|import)\s*\(?\s*'(\.{1,2}\/[^']*)'/g)]
        .map((m) => m[1])
        .filter((spec) => {
          const to = toPosix(relative(ROOT, resolve(dirname(f.abs), spec)));
          return /^(packages|apps)\//.test(to) && owner(to) !== owner(f.rel); // assets and build tools are not packages
        })
        .map((spec) => `${f.rel}: ${spec}`),
    );
    expect(bad).toEqual([]);
  });

  it(`keeps new files under ${MAX_LINES} lines`, () => {
    const long = files.filter((f) => !BIG_FILES.includes(f.rel) && f.text.split('\n').length > MAX_LINES).map((f) => `${f.rel}: ${f.text.split('\n').length} lines`);
    expect(long).toEqual([]);
  });
});
