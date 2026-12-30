import { execFileSync, spawnSync } from 'child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GITIGNORE_END_MARKER,
  GITIGNORE_START_MARKER,
  UserGitignoreChecker,
  addPathsToGitignore,
  compileGitignoreRule,
  updateManagedBlock,
  updateSyncGitignore,
} from './gitignore.ts';

describe('gitignore utilities', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `skills-gitignore-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('updateManagedBlock', () => {
    it('creates a sorted, deduplicated block for a new file', () => {
      expect(
        updateManagedBlock(null, ['/.claude/skills/z', '/.agents/skills/a', '/.claude/skills/z'])
      ).toBe(
        `${GITIGNORE_START_MARKER}\n/.agents/skills/a\n/.claude/skills/z\n${GITIGNORE_END_MARKER}\n`
      );
    });

    it('removes the block cleanly when entries become empty', () => {
      const atEnd = `node_modules\n\n${GITIGNORE_START_MARKER}\n/.agents/skills/a\n${GITIGNORE_END_MARKER}\n`;
      expect(updateManagedBlock(atEnd, [])).toBe('node_modules\n');

      const inMiddle = `node_modules\n\n${GITIGNORE_START_MARKER}\n/.agents/skills/a\n${GITIGNORE_END_MARKER}\n\n.env\n`;
      expect(updateManagedBlock(inMiddle, [])).toBe('node_modules\n\n.env\n');

      const atStart = `${GITIGNORE_START_MARKER}\n/.agents/skills/a\n${GITIGNORE_END_MARKER}\n\n.env\n`;
      expect(updateManagedBlock(atStart, [])).toBe('.env\n');

      const onlyBlock = `${GITIGNORE_START_MARKER}\n/.agents/skills/a\n${GITIGNORE_END_MARKER}\n`;
      expect(updateManagedBlock(onlyBlock, [])).toBe('');
    });
  });

  describe('UserGitignoreChecker', () => {
    it.each([
      ['.agents/', '.agents/skills/foo', false, true],
      ['.agents', '.agents/skills/foo', false, true],
      ['/.agents/', '.agents/skills/foo', false, true],
      ['/.agents', '.agents/skills/foo', false, true],
      ['.agents/skills/', '.agents/skills/foo', false, true],
      ['.agents/skills', '.agents/skills/foo', false, true],
      ['/.agents/skills/', '.agents/skills/foo', false, true],
      ['/.agents/skills', '.agents/skills/foo', false, true],
      ['.agents/skills/*', '.agents/skills/foo', false, true],
      ['.agents/skills/**', '.agents/skills/foo', false, true],
      ['**/.agents/skills/', '.agents/skills/foo', false, true],
      ['**/skills/', '.agents/skills/foo', false, true],
      ['skills/', '.agents/skills/foo', false, true],
      ['/skills/', '.agents/skills/foo', false, false],
      ['/skills/', 'skills/foo', false, true],
      ['.agents/skills/*\n!.agents/skills/custom', '.agents/skills/foo', false, true],
      // Target folder ignored via wildcard with explicit exception for foo: still covered!
      ['.agents/skills/*\n!.agents/skills/foo', '.agents/skills/foo', false, true],
      // Cannot re-include under an ignored parent directory
      ['.agents/\n!.agents/skills/', '.agents/skills/foo', false, true],
      // Ignoring siblings inside .agents/ while un-ignoring .agents/skills/
      ['.agents/*\n!.agents/skills/', '.agents/skills/foo', false, false],
      // Allowlist-style gitignore
      ['*\n!.agents/\n!.agents/skills/\n!.agents/skills/**', '.agents/skills/foo', false, false],
      ['*\n!.agents/\n!.agents/skills/', '.agents/skills/foo', false, true],
      // User already ignored specific skill
      ['/.agents/skills/foo', '.agents/skills/foo', false, true],
      ['.agents/skills/foo', '.agents/skills/foo', false, true],
      // Trailing slash matches directories (--copy) but NOT symlinks
      ['/.agents/skills/foo/', '.agents/skills/foo', false, false],
      ['/.agents/skills/foo/', '.agents/skills/foo', true, true],
      ['.agents/skills/*/', '.agents/skills/foo', false, false],
      ['.agents/skills/*/', '.agents/skills/foo', true, true],
      // Comments, blank lines, unrelated rules
      ['# .agents/skills/\nnode_modules\ndist\n', '.agents/skills/foo', false, false],
      // Character class and ?
      ['.agents/skills/???', '.agents/skills/foo', false, true],
      ['.agents/skills/[a-z]*', '.agents/skills/foo', false, true],
      ['.agents/skills/[!f]*', '.agents/skills/foo', false, false],
    ])('pattern %j on %s (isDir=%s) => covered=%s', async (content, relPath, isDir, expected) => {
      const checker = new UserGitignoreChecker(testDir, testDir, content);
      expect(await checker.isCoveredByUserRules(relPath, isDir)).toBe(expected);
    });

    it('detects nested .gitignore files inside target folders', async () => {
      mkdirSync(join(testDir, '.agents', 'skills'), { recursive: true });
      writeFileSync(join(testDir, '.agents', 'skills', '.gitignore'), '*\n');

      const checker = new UserGitignoreChecker(testDir, testDir, 'node_modules\n');
      expect(await checker.isCoveredByUserRules('.agents/skills/foo', false)).toBe(true);
      expect(await checker.isCoveredByUserRules('.claude/skills/foo', false)).toBe(false);
    });

    it('matches real git status behavior for symlinks and directories', async () => {
      execFileSync('git', ['init', '-q'], { cwd: testDir });
      mkdirSync(join(testDir, 'node_modules', 'pkg', 'skills', 'sym-skill'), { recursive: true });
      writeFileSync(join(testDir, 'node_modules', 'pkg', 'skills', 'sym-skill', 'SKILL.md'), 'hi');
      mkdirSync(join(testDir, '.agents', 'skills'), { recursive: true });
      const symTarget = join(testDir, 'node_modules', 'pkg', 'skills', 'sym-skill');
      const symLink = join(testDir, '.agents', 'skills', 'sym-skill');
      symlinkSync(
        process.platform === 'win32' ? symTarget : '../../node_modules/pkg/skills/sym-skill',
        symLink,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      mkdirSync(join(testDir, '.claude', 'skills', 'copy-skill'), { recursive: true });
      writeFileSync(join(testDir, '.claude', 'skills', 'copy-skill', 'SKILL.md'), 'hi');

      const cases: Array<[string, string, boolean]> = [
        ['.agents/', '.agents/skills/sym-skill', false],
        ['.agents/skills/', '.agents/skills/sym-skill', false],
        ['/.agents/skills/sym-skill', '.agents/skills/sym-skill', false],
        ['.agents/skills/*', '.agents/skills/sym-skill', false],
        // On Windows, junctions behave like directories in git rather than POSIX symlinks.
        ...(process.platform !== 'win32'
          ? ([
              ['/.agents/skills/sym-skill/', '.agents/skills/sym-skill', false],
              ['.agents/skills/*/', '.agents/skills/sym-skill', false],
            ] as Array<[string, string, boolean]>)
          : []),
        ['/.claude/skills/copy-skill/', '.claude/skills/copy-skill', true],
        ['/.claude/skills/copy-skill', '.claude/skills/copy-skill', true],
        ['.claude/skills/*', '.claude/skills/copy-skill', true],
        ['.claude/skills/*/', '.claude/skills/copy-skill', true],
        ['.agents/*\n!.agents/skills/', '.agents/skills/sym-skill', false],
        ['*\n!.agents/\n!.agents/skills/\n!.agents/skills/**', '.agents/skills/sym-skill', false],
      ];

      for (const [rule, relPath, isDir] of cases) {
        writeFileSync(join(testDir, '.gitignore'), `node_modules/\n${rule}\n`);
        const status = execFileSync('git', ['status', '--porcelain', '-uall'], {
          cwd: testDir,
          encoding: 'utf-8',
        });
        const expectedIgnoredByGit = !status.includes(relPath);
        const checker = new UserGitignoreChecker(testDir, testDir, `node_modules/\n${rule}\n`);
        expect(
          await checker.isPathIgnored(relPath, isDir),
          `rule=${JSON.stringify(rule)} path=${relPath} isDir=${isDir}`
        ).toBe(expectedIgnoredByGit);
      }
    });

    it('reads bracket expressions the way git does', async () => {
      execFileSync('git', ['init', '-q'], { cwd: testDir });

      const cases: Array<[rule: string, name: string, ignored: boolean]> = [
        // A `]` right after the opening bracket, or after its negation, is a member.
        ['[]s]kip', ']kip', true],
        ['[!]]kip', 'skip', true],
        ['[!]]kip', ']kip', false],
        // Named classes; an unknown name makes the whole pattern match nothing.
        ['[[:alpha:]]kip', 'skip', true],
        ['[![:upper:][:digit:]]kip', 'skip', true],
        ['[[:digit:]_]kip', 'skip', false],
        ['[[:nope:]s]kip', 'skip', false],
        // A backslash makes the next character literal, never a RegExp class.
        ['[\\d]kip', 'dkip', true],
        ['[\\d]kip', '1kip', false],
        ['[\\w]kip', 'skip', false],
        // A range that runs backwards matches only its first character.
        ['[s-a]kip', 'skip', true],
        ['[s-a]kip', 'bkip', false],
        // An unclosed bracket makes the whole pattern match nothing.
        ['[[:alpha:]', '[a', false],
        ['foo[bar', 'foo[bar', false],
      ];

      for (const [rule, name, ignored] of cases) {
        const label = `rule=${JSON.stringify(rule)} name=${name}`;
        writeFileSync(join(testDir, '.gitignore'), `${rule}\n`);
        const git = spawnSync(
          'git',
          ['-c', 'core.ignorecase=false', 'check-ignore', '-q', '--no-index', name],
          { cwd: testDir }
        );
        expect(git.status === 0, `git: ${label}`).toBe(ignored);

        const checker = new UserGitignoreChecker(testDir, testDir, `${rule}\n`);
        expect(await checker.isPathIgnored(name, false), label).toBe(ignored);
      }

      // Repeated `[:` sequences compile in linear time rather than rescanning to EOF.
      const start = performance.now();
      expect(compileGitignoreRule('[[:'.repeat(8000))).toBeNull();
      expect(compileGitignoreRule('[[:a:]'.repeat(4000))).toBeNull();
      expect(compileGitignoreRule(`${'[[:'.repeat(8000)}x]`)).not.toBeNull();
      expect(performance.now() - start).toBeLessThan(100);
    });

    it('ignores a leading UTF-8 BOM the way git does', async () => {
      execFileSync('git', ['init', '-q'], { cwd: testDir });
      mkdirSync(join(testDir, '.agents', 'skills', 'foo'), { recursive: true });
      const gitignorePath = join(testDir, '.gitignore');
      const relPath = '.agents/skills/foo';

      // Only a BOM at the very start is skipped; later ones are part of the pattern.
      for (const [content, ignored] of [
        ['\uFEFF.agents/\n', true],
        ['node_modules/\n\uFEFF.agents/\n', false],
      ] as const) {
        writeFileSync(gitignorePath, content);
        const git = spawnSync('git', ['check-ignore', '-q', '--no-index', relPath], {
          cwd: testDir,
        });
        expect(git.status === 0, `git: ${JSON.stringify(content)}`).toBe(ignored);

        const result = await addPathsToGitignore({
          cwd: testDir,
          paths: [{ relPath, isDir: true }],
        });
        expect(result.added, JSON.stringify(content)).toEqual(ignored ? [] : [`/${relPath}`]);
      }
    });

    it('applies rules to names that start with two dots', async () => {
      execFileSync('git', ['init', '-q'], { cwd: testDir });
      // `..cache` is an ordinary directory name inside the repo, not a parent reference.
      for (const [rule, relPath, ignored] of [
        ['..cache/', '..cache/skill/SKILL.md', true],
        ['/..cache', '..cache/skill/SKILL.md', true],
        ['..cache/', '..cache-other/SKILL.md', false],
      ] as const) {
        writeFileSync(join(testDir, '.gitignore'), `${rule}\n`);
        const git = spawnSync('git', ['check-ignore', '-q', '--no-index', relPath], {
          cwd: testDir,
        });
        expect(git.status === 0, `git: ${rule} ${relPath}`).toBe(ignored);

        const checker = new UserGitignoreChecker(testDir, testDir, `${rule}\n`);
        expect(await checker.isPathIgnored(relPath, false), `${rule} ${relPath}`).toBe(ignored);
      }
    });
  });

  describe('updateSyncGitignore', () => {
    const knownSkillsDirs = new Set(['.agents/skills', '.claude/skills', '.windsurf/skills']);

    it('preserves entries added outside sync (e.g. skills add --gitignore)', async () => {
      writeFileSync(
        join(testDir, '.gitignore'),
        [
          'node_modules',
          '',
          GITIGNORE_START_MARKER,
          '/.agents/skills/added-skill',
          '/.claude/skills/added-skill',
          '/.agents/skills/pruned-skill',
          GITIGNORE_END_MARKER,
          '',
        ].join('\n')
      );

      const res = await updateSyncGitignore({
        cwd: testDir,
        mode: 'auto',
        frozen: false,
        dryRun: false,
        syncedPaths: [{ relPath: '.agents/skills/synced-skill', isDir: false }],
        activeSkillNames: new Set(['synced-skill']),
        preservedSkillNames: new Set(['added-skill']),
        prunedPaths: new Set(['.agents/skills/pruned-skill']),
        knownSkillsDirs,
      });

      expect(res).toEqual({
        status: 'updated',
        added: ['/.agents/skills/synced-skill'],
        removed: ['/.agents/skills/pruned-skill'],
      });
      expect(readFileSync(join(testDir, '.gitignore'), 'utf-8')).toBe(
        [
          'node_modules',
          '',
          GITIGNORE_START_MARKER,
          '/.agents/skills/added-skill',
          '/.agents/skills/synced-skill',
          '/.claude/skills/added-skill',
          GITIGNORE_END_MARKER,
          '',
        ].join('\n')
      );
    });

    it('preserves unlocked non-sync paths (e.g. Eve subagents) even when a synced skill has the same name', async () => {
      const subagentSkillDir = join(testDir, 'agent', 'subagents', 'priv', 'skills', 'secret');
      mkdirSync(subagentSkillDir, { recursive: true });
      writeFileSync(join(subagentSkillDir, 'SKILL.md'), 'private');

      // Also a non-sync real directory inside a known skills dir that sync did not remove
      const foreignDir = join(testDir, '.windsurf', 'skills', 'secret');
      mkdirSync(foreignDir, { recursive: true });
      writeFileSync(join(foreignDir, 'SKILL.md'), 'private');

      writeFileSync(
        join(testDir, '.gitignore'),
        [
          'node_modules',
          '',
          GITIGNORE_START_MARKER,
          '/.windsurf/skills/secret',
          '/agent/subagents/priv/skills/secret',
          GITIGNORE_END_MARKER,
          '',
        ].join('\n')
      );

      // Dependency ships a colliding skill named `secret`
      const activeRun = await updateSyncGitignore({
        cwd: testDir,
        mode: 'auto',
        frozen: false,
        dryRun: false,
        syncedPaths: [{ relPath: '.agents/skills/secret', isDir: false }],
        activeSkillNames: new Set(['secret']),
        knownSkillsDirs,
      });

      expect(activeRun.removed).toEqual([]);
      expect(readFileSync(join(testDir, '.gitignore'), 'utf-8')).toBe(
        [
          'node_modules',
          '',
          GITIGNORE_START_MARKER,
          '/.agents/skills/secret',
          '/.windsurf/skills/secret',
          '/agent/subagents/priv/skills/secret',
          GITIGNORE_END_MARKER,
          '',
        ].join('\n')
      );

      // Even when the colliding synced path is pruned in --dry-run, only the exact
      // sync-owned pruned path is scheduled for removal — never the private subagent
      // or foreign directory.
      mkdirSync(join(testDir, '.agents', 'skills', 'secret'), { recursive: true });
      const dryRun = await updateSyncGitignore({
        cwd: testDir,
        mode: 'auto',
        frozen: false,
        dryRun: true,
        syncedPaths: [],
        activeSkillNames: new Set(),
        prunedPaths: new Set(['.agents/skills/secret']),
        knownSkillsDirs,
      });

      expect(dryRun.removed).toEqual(['/.agents/skills/secret']);
    });

    it('refuses to read or write through symlinked or non-regular .gitignore files', async () => {
      const projectDir = join(testDir, 'project');
      const externalDir = join(testDir, 'external');
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(externalDir, { recursive: true });

      const externalFile = join(externalDir, 'gitconfig');
      const originalContent = '[user]\n\tname = keep\n';
      writeFileSync(externalFile, originalContent);

      const gitignorePath = join(projectDir, '.gitignore');
      symlinkSync(externalFile, gitignorePath);

      const syncRes = await updateSyncGitignore({
        cwd: projectDir,
        mode: 'always',
        frozen: false,
        dryRun: false,
        syncedPaths: [{ relPath: '.agents/skills/synced-skill', isDir: false }],
        activeSkillNames: new Set(['synced-skill']),
        knownSkillsDirs,
      });
      expect(syncRes).toEqual({ status: 'unsafe', added: [], removed: [] });
      expect(readFileSync(externalFile, 'utf-8')).toBe(originalContent);
      expect(lstatSync(gitignorePath).isSymbolicLink()).toBe(true);

      // Dangling symlink must neither create the external target nor overwrite the symlink.
      rmSync(gitignorePath);
      const danglingTarget = join(externalDir, 'created-via-dangling');
      symlinkSync(danglingTarget, gitignorePath);

      const addRes = await addPathsToGitignore({
        cwd: projectDir,
        paths: [{ relPath: '.agents/skills/added-skill', isDir: false }],
      });
      expect(addRes).toEqual({ status: 'unsafe', added: [], removed: [] });
      expect(existsSync(danglingTarget)).toBe(false);
      expect(lstatSync(gitignorePath).isSymbolicLink()).toBe(true);

      // Non-regular entry (directory) is skipped cleanly without throwing.
      rmSync(gitignorePath);
      mkdirSync(gitignorePath);
      const dirRes = await updateSyncGitignore({
        cwd: projectDir,
        mode: 'always',
        frozen: false,
        dryRun: false,
        syncedPaths: [{ relPath: '.agents/skills/synced-skill', isDir: false }],
        activeSkillNames: new Set(['synced-skill']),
        knownSkillsDirs,
      });
      expect(dirRes).toEqual({ status: 'unsafe', added: [], removed: [] });

      // Nested symlinked .gitignore is ignored rather than followed by UserGitignoreChecker.
      const externalIgnore = join(externalDir, 'rules');
      writeFileSync(externalIgnore, '*\n');
      mkdirSync(join(projectDir, '.agents', 'skills'), { recursive: true });
      symlinkSync(externalIgnore, join(projectDir, '.agents', 'skills', '.gitignore'));

      const checker = new UserGitignoreChecker(projectDir, projectDir, null);
      expect(await checker.isCoveredByUserRules('.agents/skills/foo', false)).toBe(false);
    });
  });
});
