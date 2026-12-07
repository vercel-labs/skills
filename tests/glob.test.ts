import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, posix } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSync } from '../src/commands/sync.ts';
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
  // Extglobs: !(a|b), @(a|b), ?(a|b), +(a|b), *(a|b)
  ['foo', '!(bar)'],
  ['bar', '!(bar)'],
  ['', '!()'],
  ['a', '!()'],
  ['foo/bar', '!(bar)'],
  ['foo/bar', '!(foo/baz)'],
  ['foo/bar', 'foo/!(baz)'],
  ['foo/bar', 'foo/!(bar)'],
  ['@acme/secret', '@acme/!(public)'],
  ['@acme/public', '@acme/!(public)'],
  ['pkg-a', 'pkg-!(b|c)'],
  ['pkg-b', 'pkg-!(b|c)'],
  ['a/b', '**/!(c)'],
  ['a/c', '**/!(c)'],
  ['a', '@(a|b)'],
  ['ab', '@(a|b)'],
  ['secret-1', '@(secret|internal)-*'],
  ['public-1', '@(secret|internal)-*'],
  ['', '?(a|b)'],
  ['a', '?(a|b)'],
  ['ab', '?(a|b)'],
  ['beta-skill', '?(beta-)skill'],
  ['skill', '?(beta-)skill'],
  ['', '+(a|b)'],
  ['a', '+(a|b)'],
  ['ab', '+(a|b)'],
  ['debug-debug-skill', '+(debug-)skill'],
  ['', '*(a|b)'],
  ['ababa', '*(a|b)'],
  ['pre-pre-internal', '*(pre-)internal'],
  ['internal', '*(pre-)internal'],
  ['!(a', '!(a'],
  ['ac', '!(a|b)c'],
  ['xc', '!(a|b)c'],
  ['c', '!(a|b)c'],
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
    expect(fallbackMatchesGlob('a'.repeat(30) + 'c', '+(+(+(+(+(a)))))b')).toBe(false);
    expect(fallbackMatchesGlob('a'.repeat(30) + 'c', '*(a|aa)b')).toBe(false);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe('sync exclusions under forced fallbackMatchesGlob', () => {
  const originalCwd = process.cwd();
  const originalMatchesGlob = (posix as { matchesGlob?: typeof fallbackMatchesGlob }).matchesGlob;
  let projectDir: string | undefined;

  afterEach(() => {
    process.chdir(originalCwd);
    (posix as { matchesGlob?: typeof fallbackMatchesGlob }).matchesGlob = originalMatchesGlob;
    vi.restoreAllMocks();
    if (projectDir) {
      rmSync(projectDir, { recursive: true, force: true });
      projectDir = undefined;
    }
  });

  it('enforces extglob --exclude patterns when path.posix.matchesGlob is unavailable', async () => {
    projectDir = mkdtempSync(join(tmpdir(), 'skills-sync-extglob-'));
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({
        name: 'extglob-test',
        dependencies: {
          '@acme/public': '1.0.0',
          '@acme/secret': '1.0.0',
          'other-lib': '1.0.0',
        },
      })
    );

    const addPkgSkill = (pkg: string, skill: string) => {
      const dir = join(projectDir!, 'node_modules', ...pkg.split('/'), 'skills', skill);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: ${skill}\ndescription: ${skill} skill\n---\n`
      );
      writeFileSync(
        join(projectDir!, 'node_modules', ...pkg.split('/'), 'package.json'),
        JSON.stringify({ name: pkg, version: '1.0.0' })
      );
    };

    addPkgSkill('@acme/public', 'pub-keep');
    addPkgSkill('@acme/public', 'pub-drop');
    addPkgSkill('@acme/secret', 'sec-skill');
    addPkgSkill('other-lib', 'other-skill');

    (posix as { matchesGlob?: typeof fallbackMatchesGlob }).matchesGlob = undefined;
    process.chdir(projectDir);

    await runSync([], {
      yes: true,
      agent: ['universal'],
      exclude: ['@acme/!(public)', '@acme/public#!(pub-keep)', '@(other-lib|unused)'],
      frozenLockfile: false,
    });

    const installed = (name: string) => existsSync(join(projectDir!, '.agents', 'skills', name));
    expect(installed('pub-keep')).toBe(true);
    expect(installed('pub-drop')).toBe(false);
    expect(installed('sec-skill')).toBe(false);
    expect(installed('other-skill')).toBe(false);
  });
});
