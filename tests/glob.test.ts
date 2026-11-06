import { posix } from 'path';
import { describe, expect, it } from 'vitest';
import { fallbackMatchesGlob } from '../src/utils/glob.ts';

const cases: [path: string, pattern: string][] = [
  ['pkg', 'pkg'],
  ['pkg', 'pk'],
  ['pkg-a', 'pkg-*'],
  ['pkg.a', 'pkg?a'],
  ['pkg+a', 'pkg+a'],
  ['@acme/docs', '@acme/*'],
  ['@acme/docs', '@acme/**'],
  ['@acme/docs', '@other/*'],
  ['@acme/docs', '*'],
  ['@acme/docs', '**'],
  ['packages/a/b', 'packages/*'],
  ['packages/a/b', 'packages/**'],
  ['packages/a', 'packages/**'],
  ['packages', 'packages/**'],
  ['packages/a', 'packages/**/a'],
  ['packages/xa', 'packages/**/a'],
  ['packages/x/y/a', 'packages/**/a'],
  ['a/b/c', '**/c'],
  ['c', '**/c'],
  ['xc', '**/c'],
  ['a-b', 'a**b'],
  ['a/b', 'a**b'],
  ['a/b', 'a**/b'],
  ['a/x/b', 'a**/b'],
  ['a/b', 'a/**b'],
  ['a/x/b', 'a/**b'],
  ['a/b', '***'],
  ['docs-b', '*-b'],
  ['docs-a', '*-b'],
  ['docs-a', 'docs-[ab]'],
  ['docs-c', 'docs-[ab]'],
  ['docs-b', 'docs-[a-c]'],
  ['docs-d', 'docs-[a-c]'],
  ['docs-a', 'docs-[z-a]'],
  ['docs--', 'docs-[-a]'],
  ['docs--', 'docs-[a-]'],
  ['docs-]', 'docs-[]a]'],
  ['docs-]', 'docs-[!]a]'],
  ['docs-c', 'docs-[!ab]'],
  ['docs-a', 'docs-[!ab]'],
  ['docs-c', 'docs-[^ab]'],
  ['docs-a', 'docs-[^ab]'],
  ['docs-/', 'docs-[!ab]'],
  ['docs-[a', 'docs-[a'],
  ['docs-a', 'docs-{a,b}'],
  ['docs-c', 'docs-{a,b}'],
  ['docs-{a}', 'docs-{a}'],
  ['docs-a', 'docs-{a}'],
  ['docs-b', 'docs-{a,{b,c}}'],
  ['docs-a', 'docs-{a,}'],
  ['docs-', 'docs-{a,}'],
  ['packages/internal', 'packages/{internal,private}'],
  ['a/b/c', '{a/**,x}'],
  ['a/b', '{**,x}/b'],
  ['a/b/c', '{a/**,x}c'],
  ['a/bc', '{a/**,x}c'],
];

describe('fallbackMatchesGlob', () => {
  it.each(cases)('%s vs %s agrees with path.matchesGlob', (path, pattern) => {
    expect(fallbackMatchesGlob(path, pattern)).toBe(posix.matchesGlob(path, pattern));
  });

  it('runs in polynomial time on backtracking-heavy patterns (no ReDoS)', () => {
    const start = performance.now();
    expect(fallbackMatchesGlob('a'.repeat(40) + 'c', 'a*'.repeat(20) + 'b')).toBe(false);
    expect(fallbackMatchesGlob('a/'.repeat(30) + 'c', '**/'.repeat(20) + 'b')).toBe(false);
    expect(fallbackMatchesGlob('a'.repeat(30) + 'c', '{a,a}'.repeat(25) + 'b')).toBe(false);
    expect(performance.now() - start).toBeLessThan(100);
  });
});
