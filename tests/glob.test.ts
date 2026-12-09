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
  // Brace sequences: numeric ranges, negative, zero-padded, stepped, reversed
  ['skill-1', 'skill-{1..3}'],
  ['skill-2', 'skill-{1..3}'],
  ['skill-3', 'skill-{1..3}'],
  ['skill-4', 'skill-{1..3}'],
  ['skill-0', 'skill-{1..3}'],
  ['skill-01', 'skill-{1..3}'],
  ['skill-{1..3}', 'skill-{1..3}'],
  ['1', '{1..1}'],
  ['skill-2', 'skill-{3..1}'],
  ['skill-1', 'skill-{3..1}'],
  ['skill-3', 'skill-{3..1}'],
  ['-3', '{-3..1}'],
  ['-2', '{-3..1}'],
  ['0', '{-3..1}'],
  ['1', '{-3..1}'],
  ['2', '{-3..1}'],
  ['-4', '{-3..1}'],
  ['-2', '{1..-3}'],
  ['-1', '{-3..-1}'],
  ['-0', '{-1..1}'],
  ['0', '{-0..5}'],
  ['-0', '{-0..5}'],
  ['0', '{-0..0}'],
  ['-0', '{-0..0}'],
  ['01', '{01..05}'],
  ['1', '{01..05}'],
  ['05', '{01..05}'],
  ['001', '{001..010}'],
  ['010', '{001..010}'],
  ['10', '{001..010}'],
  ['01', '{01..5}'],
  ['1', '{01..5}'],
  ['05', '{1..05}'],
  ['5', '{1..05}'],
  ['001', '{01..100}'],
  ['010', '{01..100}'],
  ['100', '{01..100}'],
  ['01', '{01..100}'],
  ['-03', '{-03..03}'],
  ['-01', '{-03..03}'],
  ['-001', '{-03..03}'],
  ['-1', '{-03..03}'],
  ['000', '{-03..03}'],
  ['00', '{-03..03}'],
  ['003', '{-03..03}'],
  ['03', '{-03..03}'],
  ['-00', '{-03..03}'],
  ['-1', '{-1..03}'],
  ['00', '{-1..03}'],
  ['03', '{-1..03}'],
  ['-01', '{-1..003}'],
  ['000', '{-1..003}'],
  ['-10', '{-10..05}'],
  ['-09', '{-10..05}'],
  ['005', '{-10..05}'],
  ['000', '{-00..01}'],
  ['-00', '{-00..01}'],
  ['00', '{-0..05}'],
  ['000', '{-0..05}'],
  ['0000', '{-000..1}'],
  ['000', '{-000..1}'],
  ['00', '{00..0}'],
  ['0', '{00..0}'],
  ['00', '{0..00}'],
  ['005', '{00..05}5'],
  ['05', '{0..10}5'],
  ['1', '{1..10..2}'],
  ['2', '{1..10..2}'],
  ['3', '{1..10..2}'],
  ['9', '{1..10..2}'],
  ['10', '{1..10..2}'],
  ['10', '{10..1..2}'],
  ['8', '{10..1..2}'],
  ['9', '{10..1..2}'],
  ['2', '{10..1..2}'],
  ['1', '{10..1..2}'],
  ['10', '{10..1..-2}'],
  ['8', '{10..1..-2}'],
  ['1', '{1..10..-2}'],
  ['3', '{1..10..-2}'],
  ['1', '{1..5..02}'],
  ['3', '{1..5..02}'],
  ['03', '{1..5..02}'],
  ['1', '{1..5..10}'],
  ['5', '{1..5..10}'],
  ['5', '{5..1..10}'],
  ['1', '{5..1..10}'],
  ['-1', '{-1..-5..2}'],
  ['-3', '{-1..-5..2}'],
  ['-2', '{-1..-5..2}'],
  ['-5', '{-5..-1..2}'],
  ['-4', '{-5..-1..2}'],
  ['01', '{01..10..2}'],
  ['03', '{01..10..2}'],
  // Brace sequences: alphabetic ranges
  ['a', '{a..e}'],
  ['c', '{a..e}'],
  ['e', '{a..e}'],
  ['f', '{a..e}'],
  ['A', '{a..e}'],
  ['C', '{A..E}'],
  ['c', '{A..E}'],
  ['c', '{e..a}'],
  ['C', '{Z..A}'],
  ['a', '{a..e..2}'],
  ['b', '{a..e..2}'],
  ['c', '{a..e..2}'],
  ['e', '{a..e..2}'],
  ['e', '{e..a..2}'],
  ['c', '{e..a..2}'],
  ['e', '{e..a..-2}'],
  ['a', '{a..e..-2}'],
  ['a', '{a..a}'],
  ['[', '{Z..a}'],
  ['_', '{Z..a}'],
  ['a', '{a..Z..2}'],
  ['_', '{a..Z..2}'],
  ['Z', '{a..Z..2}'],
  // Invalid / literal brace sequences
  ['{0..a}', '{0..a}'],
  ['a', '{0..a}'],
  ['{ab..cd}', '{ab..cd}'],
  ['ab', '{ab..cd}'],
  ['{!..~}', '{!..~}'],
  ['{+1..+3}', '{+1..+3}'],
  ['1', '{+1..+3}'],
  ['{1..5..+2}', '{1..5..+2}'],
  ['{1..5..a}', '{1..5..a}'],
  ['{1..5..}', '{1..5..}'],
  ['{1..3..1..1}', '{1..3..1..1}'],
  ['{ 1..3}', '{ 1..3}'],
  ['{1..3 }', '{1..3 }'],
  ['{..}', '{..}'],
  ['{1..}', '{1..}'],
  ['{..1}', '{..1}'],
  ['1..2', '{1..2,3}'],
  ['1', '{1..2,3}'],
  ['3', '{1..2,3}'],
  // Nested, adjacent, and combined brace sequences
  ['a-2-b', 'a-{1..3}-{a..c}'],
  ['a-4-b', 'a-{1..3}-{a..c}'],
  ['110', '{1..10}{1..10}'],
  ['101', '{1..10}{1..10}'],
  ['1010', '{1..10}{1..10}'],
  ['1011', '{1..10}{1..10}'],
  ['a-2', '{a-{1..3},b}'],
  ['b', '{a-{1..3},b}'],
  ['a-1', 'a-{{1..2},3}'],
  ['a-3', 'a-{{1..2},3}'],
  ['2', '{{1..2},{4..5}}'],
  ['5', '{{1..2},{4..5}}'],
  ['3', '{{1..2},{4..5}}'],
  ['{{1..2}}', '{{1..2}}'],
  ['{1}', '{{1..2}}'],
  ['{a-{1..2}}', '{a-{1..2}}'],
  ['{a-1}', '{a-{1..2}}'],
  ['{a-{1..2}}', '{{a-{1..2}},b}'],
  ['{a-1}', '{{a-{1..2}},b}'],
  ['{a-1}', '{{a,b}-{1..2}}'],
  ['{b-2}', '{{a,b}-{1..2}}'],
  ['{{a-1}}', '{{{a,b}-{1..2}}}'],
  ['{a-1', '{a-{1..2}'],
  ['a-1}', 'a-{1..2}}'],
  ['a/b/2', '**/{1..3}'],
  ['2', '**/{1..3}'],
  ['1/a/b', '{1..3}/**'],
  ['1', '{1..3}/**'],
  ['packages/app-02', 'packages/app-{01..05}'],
  ['packages/app-2', 'packages/app-{01..05}'],
  ['a-2', '@(a-{1..3}|b)'],
  ['b', '@(a-{1..3}|b)'],
  ['a-4', '@(a-{1..3}|b)'],
  ['v2-skill', '?(v{1..3}-)skill'],
  ['skill', '?(v{1..3}-)skill'],
  ['v4-skill', '?(v{1..3}-)skill'],
  ['a-1-a-1-', '+(a-{1..2}-)'],
  ['a-3-a-3-', '+(a-{1..2}-)'],
];

describe('fallbackMatchesGlob', () => {
  it.each(cases)('%s vs %s agrees with path.matchesGlob', (path, pattern) => {
    expect(fallbackMatchesGlob(path, pattern)).toBe(posix.matchesGlob(path, pattern));
  });

  it('treats zero-step brace ranges as step 1 without throwing', () => {
    // Tested directly rather than against posix.matchesGlob because Node 22 throws
    // RangeError: Invalid array length on step 0 brace ranges.
    expect(fallbackMatchesGlob('1', '{1..5..0}')).toBe(true);
    expect(fallbackMatchesGlob('2', '{1..5..0}')).toBe(true);
    expect(fallbackMatchesGlob('5', '{1..5..0}')).toBe(true);
    expect(fallbackMatchesGlob('6', '{1..5..0}')).toBe(false);
    expect(fallbackMatchesGlob('2', '{1..5..-0}')).toBe(true);
    expect(fallbackMatchesGlob('2', '{1..5..00}')).toBe(true);
    expect(fallbackMatchesGlob('a', '{a..e..0}')).toBe(true);
    expect(fallbackMatchesGlob('b', '{a..e..0}')).toBe(true);
    expect(fallbackMatchesGlob('f', '{a..e..0}')).toBe(false);
    expect(fallbackMatchesGlob('b', '{e..a..0}')).toBe(true);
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

  it('matches huge and adversarial brace ranges without expanding them', () => {
    const start = performance.now();
    expect(fallbackMatchesGlob('skill-500000000', 'skill-{1..1000000000}')).toBe(true);
    expect(fallbackMatchesGlob('skill-1000000001', 'skill-{1..1000000000}')).toBe(false);
    expect(fallbackMatchesGlob('skill-500000000', 'skill-{0..1000000000..2}')).toBe(true);
    expect(fallbackMatchesGlob('skill-500000001', 'skill-{0..1000000000..2}')).toBe(false);
    expect(fallbackMatchesGlob('skill-000500000', 'skill-{000000001..999999999}')).toBe(true);
    expect(fallbackMatchesGlob('skill-500000', 'skill-{000000001..999999999}')).toBe(false);
    expect(fallbackMatchesGlob('skill--500000000', 'skill-{-1000000000..1000000000..2}')).toBe(
      true
    );
    expect(
      fallbackMatchesGlob('skill-99999999999999999999', 'skill-{1..99999999999999999999}')
    ).toBe(true);
    expect(fallbackMatchesGlob('1'.repeat(40) + 'x', '{1..1000000000}'.repeat(20) + 'y')).toBe(
      false
    );
    expect(fallbackMatchesGlob('a', '{a..z..999999999999999999999999}')).toBe(true);
    expect(fallbackMatchesGlob('b', '{a..z..999999999999999999999999}')).toBe(false);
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

  it('enforces brace-range --exclude patterns when path.posix.matchesGlob is unavailable', async () => {
    projectDir = mkdtempSync(join(tmpdir(), 'skills-sync-brace-range-'));
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({
        name: 'brace-range-test',
        dependencies: {
          'suite-pkg': '1.0.0',
          'pkg-01': '1.0.0',
          'pkg-02': '1.0.0',
          'pkg-04': '1.0.0',
          '@acme/lib-a': '1.0.0',
          '@acme/lib-c': '1.0.0',
          '@acme/lib-d': '1.0.0',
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

    addPkgSkill('suite-pkg', 'skill-1');
    addPkgSkill('suite-pkg', 'skill-2');
    addPkgSkill('suite-pkg', 'skill-3');
    addPkgSkill('suite-pkg', 'skill-4');
    addPkgSkill('pkg-01', 'padded-1');
    addPkgSkill('pkg-02', 'padded-2');
    addPkgSkill('pkg-04', 'padded-4');
    addPkgSkill('@acme/lib-a', 'alpha-a');
    addPkgSkill('@acme/lib-c', 'alpha-c');
    addPkgSkill('@acme/lib-d', 'alpha-d');

    (posix as { matchesGlob?: typeof fallbackMatchesGlob }).matchesGlob = undefined;
    process.chdir(projectDir);

    await runSync([], {
      yes: true,
      agent: ['universal'],
      exclude: ['suite-pkg#skill-{1..3}', 'pkg-{01..03}', '@acme/lib-{a..c}'],
      frozenLockfile: false,
    });

    const installed = (name: string) => existsSync(join(projectDir!, '.agents', 'skills', name));
    expect(installed('skill-1')).toBe(false);
    expect(installed('skill-2')).toBe(false);
    expect(installed('skill-3')).toBe(false);
    expect(installed('skill-4')).toBe(true);
    expect(installed('padded-1')).toBe(false);
    expect(installed('padded-2')).toBe(false);
    expect(installed('padded-4')).toBe(true);
    expect(installed('alpha-a')).toBe(false);
    expect(installed('alpha-c')).toBe(false);
    expect(installed('alpha-d')).toBe(true);
  });

  it('enforces negated brace-range workspace patterns when path.posix.matchesGlob is unavailable', async () => {
    projectDir = mkdtempSync(join(tmpdir(), 'skills-sync-workspace-range-'));
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({
        name: 'workspace-range-test',
        workspaces: ['apps/*', '!apps/legacy-{1..2}', '!apps/batch-{01..02}'],
      })
    );

    const addWorkspaceDepSkill = (workspaceDir: string, pkg: string, skill: string) => {
      const wsPath = join(projectDir!, workspaceDir);
      mkdirSync(wsPath, { recursive: true });
      writeFileSync(
        join(wsPath, 'package.json'),
        JSON.stringify({
          name: workspaceDir.replace('/', '-'),
          dependencies: { [pkg]: '1.0.0' },
        })
      );
      const skillDir = join(wsPath, 'node_modules', pkg, 'skills', skill);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---\nname: ${skill}\ndescription: ${skill} skill\n---\n`
      );
      writeFileSync(
        join(wsPath, 'node_modules', pkg, 'package.json'),
        JSON.stringify({ name: pkg, version: '1.0.0' })
      );
    };

    addWorkspaceDepSkill('apps/web', 'lib-web', 'skill-web');
    addWorkspaceDepSkill('apps/legacy-1', 'lib-legacy-1', 'skill-legacy-1');
    addWorkspaceDepSkill('apps/legacy-2', 'lib-legacy-2', 'skill-legacy-2');
    addWorkspaceDepSkill('apps/legacy-3', 'lib-legacy-3', 'skill-legacy-3');
    addWorkspaceDepSkill('apps/batch-01', 'lib-batch-01', 'skill-batch-01');
    addWorkspaceDepSkill('apps/batch-03', 'lib-batch-03', 'skill-batch-03');

    (posix as { matchesGlob?: typeof fallbackMatchesGlob }).matchesGlob = undefined;
    process.chdir(projectDir);

    await runSync([], {
      yes: true,
      agent: ['universal'],
      recursive: true,
      frozenLockfile: false,
    });

    const installed = (name: string) => existsSync(join(projectDir!, '.agents', 'skills', name));
    expect(installed('skill-web')).toBe(true);
    expect(installed('skill-legacy-1')).toBe(false);
    expect(installed('skill-legacy-2')).toBe(false);
    expect(installed('skill-legacy-3')).toBe(true);
    expect(installed('skill-batch-01')).toBe(false);
    expect(installed('skill-batch-03')).toBe(true);
  });
});
