import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  GITIGNORE_END_MARKER,
  GITIGNORE_START_MARKER,
  UserGitignoreChecker,
  addPathsToGitignore,
  findGitRoot,
  findManagedBlock,
  stripManagedBlock,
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

  describe('findGitRoot', () => {
    it('returns null outside a git repository', () => {
      expect(findGitRoot(testDir)).toBeNull();
    });

    it('finds a .git directory in cwd or an ancestor', () => {
      mkdirSync(join(testDir, '.git'));
      const nested = join(testDir, 'packages', 'web');
      mkdirSync(nested, { recursive: true });

      expect(findGitRoot(testDir)).toBe(testDir);
      expect(findGitRoot(nested)).toBe(testDir);
    });

    it('finds a .git file (worktree or submodule)', () => {
      writeFileSync(join(testDir, '.git'), 'gitdir: /some/worktree/gitdir\n');
      expect(findGitRoot(testDir)).toBe(testDir);
    });
  });

  describe('findManagedBlock and stripManagedBlock', () => {
    it('returns null when markers are absent', () => {
      expect(findManagedBlock(['node_modules', 'dist'])).toBeNull();
    });

    it('returns malformed when start marker has no end marker', () => {
      expect(findManagedBlock(['node_modules', GITIGNORE_START_MARKER, '/.agents/skills/a'])).toBe(
        'malformed'
      );
    });

    it('extracts entries and strips only the managed section', () => {
      const content = [
        'node_modules',
        '',
        GITIGNORE_START_MARKER,
        '/.agents/skills/a',
        '# comment inside block',
        '/.claude/skills/a',
        GITIGNORE_END_MARKER,
        '',
        '.env',
        '',
      ].join('\n');

      const block = findManagedBlock(content.split('\n'));
      expect(block).toEqual({
        startLine: 2,
        endLine: 6,
        entries: ['/.agents/skills/a', '/.claude/skills/a'],
      });
      expect(stripManagedBlock(content)).toBe('node_modules\n\n\n.env');
    });
  });

  describe('updateManagedBlock', () => {
    it('returns null for missing file with no entries', () => {
      expect(updateManagedBlock(null, [])).toBeNull();
    });

    it('creates a sorted, deduplicated block for a new file', () => {
      expect(
        updateManagedBlock(null, ['/.claude/skills/z', '/.agents/skills/a', '/.claude/skills/z'])
      ).toBe(
        `${GITIGNORE_START_MARKER}\n/.agents/skills/a\n/.claude/skills/z\n${GITIGNORE_END_MARKER}\n`
      );
    });

    it('appends a block separated by a blank line to existing content', () => {
      expect(updateManagedBlock('node_modules\ndist\n', ['/.agents/skills/a'])).toBe(
        `node_modules\ndist\n\n${GITIGNORE_START_MARKER}\n/.agents/skills/a\n${GITIGNORE_END_MARKER}\n`
      );
    });

    it('handles existing files without a trailing newline or with extra trailing blank lines', () => {
      expect(updateManagedBlock('node_modules', ['/.agents/skills/a'])).toBe(
        `node_modules\n\n${GITIGNORE_START_MARKER}\n/.agents/skills/a\n${GITIGNORE_END_MARKER}\n`
      );
      expect(updateManagedBlock('node_modules\n\n\n', ['/.agents/skills/a'])).toBe(
        `node_modules\n\n${GITIGNORE_START_MARKER}\n/.agents/skills/a\n${GITIGNORE_END_MARKER}\n`
      );
    });

    it('replaces an existing block in place without disturbing surrounding lines', () => {
      const existing = [
        'node_modules',
        '',
        GITIGNORE_START_MARKER,
        '/.agents/skills/old',
        GITIGNORE_END_MARKER,
        '',
        '.env',
        '',
      ].join('\n');

      expect(updateManagedBlock(existing, ['/.agents/skills/new'])).toBe(
        [
          'node_modules',
          '',
          GITIGNORE_START_MARKER,
          '/.agents/skills/new',
          GITIGNORE_END_MARKER,
          '',
          '.env',
          '',
        ].join('\n')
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

    it('preserves CRLF line endings', () => {
      const existing = 'node_modules\r\ndist\r\n';
      expect(updateManagedBlock(existing, ['/.agents/skills/a'])).toBe(
        `node_modules\r\ndist\r\n\r\n${GITIGNORE_START_MARKER}\r\n/.agents/skills/a\r\n${GITIGNORE_END_MARKER}\r\n`
      );
    });

    it('returns null when markers are malformed', () => {
      const malformed = `node_modules\n${GITIGNORE_START_MARKER}\n/.agents/skills/a\n`;
      expect(updateManagedBlock(malformed, ['/.agents/skills/b'])).toBeNull();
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

    it('ignores entries inside our own managed block so re-runs do not oscillate', async () => {
      const content = [
        'node_modules',
        '',
        GITIGNORE_START_MARKER,
        '/.agents/skills/foo',
        GITIGNORE_END_MARKER,
        '',
      ].join('\n');
      const checker = new UserGitignoreChecker(testDir, testDir, content);
      expect(await checker.isCoveredByUserRules('.agents/skills/foo', false)).toBe(false);
    });

    it('detects nested .gitignore files inside target folders', async () => {
      mkdirSync(join(testDir, '.agents', 'skills'), { recursive: true });
      writeFileSync(join(testDir, '.agents', 'skills', '.gitignore'), '*\n');

      const checker = new UserGitignoreChecker(testDir, testDir, 'node_modules\n');
      expect(await checker.isCoveredByUserRules('.agents/skills/foo', false)).toBe(true);
      expect(await checker.isCoveredByUserRules('.claude/skills/foo', false)).toBe(false);
    });

    it('respects ancestor .gitignore in monorepo subdirectories', async () => {
      mkdirSync(join(testDir, '.git'));
      const subDir = join(testDir, 'packages', 'web');
      mkdirSync(subDir, { recursive: true });

      // Anchored `.agents/skills/` at repo root does NOT ignore `packages/web/.agents/skills/`
      writeFileSync(join(testDir, '.gitignore'), '.agents/skills/\n.claude/\n');
      const checker = new UserGitignoreChecker(subDir, testDir, 'dist\n');
      expect(await checker.isCoveredByUserRules('.agents/skills/foo', false)).toBe(false);
      // Unanchored `.claude/` at repo root DOES ignore `packages/web/.claude/`
      expect(await checker.isCoveredByUserRules('.claude/skills/foo', false)).toBe(true);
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
  });

  describe('updateSyncGitignore', () => {
    const knownSkillsDirs = new Set(['.agents/skills', '.claude/skills', '.windsurf/skills']);

    it('preserves teammate entries for active skills and removes pruned skills', async () => {
      writeFileSync(
        join(testDir, '.gitignore'),
        [
          'node_modules',
          '',
          GITIGNORE_START_MARKER,
          '/.agents/skills/active-skill',
          '/.claude/skills/active-skill',
          '/.agents/skills/pruned-skill',
          '/.claude/skills/pruned-skill',
          GITIGNORE_END_MARKER,
          '',
        ].join('\n')
      );

      const res = await updateSyncGitignore({
        cwd: testDir,
        mode: 'auto',
        frozen: false,
        dryRun: false,
        syncedPaths: [
          { relPath: '.agents/skills/active-skill', isDir: false },
          { relPath: '.windsurf/skills/active-skill', isDir: false },
        ],
        activeSkillNames: new Set(['active-skill']),
        knownSkillsDirs,
      });

      expect(res).toEqual({
        status: 'updated',
        added: ['/.windsurf/skills/active-skill'],
        removed: ['/.agents/skills/pruned-skill', '/.claude/skills/pruned-skill'],
      });
      expect(readFileSync(join(testDir, '.gitignore'), 'utf-8')).toBe(
        [
          'node_modules',
          '',
          GITIGNORE_START_MARKER,
          '/.agents/skills/active-skill',
          '/.claude/skills/active-skill',
          '/.windsurf/skills/active-skill',
          GITIGNORE_END_MARKER,
          '',
        ].join('\n')
      );
    });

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
  });

  describe('addPathsToGitignore', () => {
    it('creates, merges, and skips paths whose target folder is already ignored', async () => {
      const first = await addPathsToGitignore({
        cwd: testDir,
        paths: [
          { relPath: '.agents/skills/alpha', isDir: true },
          { relPath: '.claude/skills/alpha', isDir: false },
        ],
      });
      expect(first).toEqual({
        status: 'created',
        added: ['/.agents/skills/alpha', '/.claude/skills/alpha'],
        removed: [],
      });

      const second = await addPathsToGitignore({
        cwd: testDir,
        paths: [{ relPath: '.agents/skills/beta', isDir: true }],
      });
      expect(second).toEqual({
        status: 'updated',
        added: ['/.agents/skills/beta'],
        removed: [],
      });
      expect(readFileSync(join(testDir, '.gitignore'), 'utf-8')).toBe(
        [
          GITIGNORE_START_MARKER,
          '/.agents/skills/alpha',
          '/.agents/skills/beta',
          '/.claude/skills/alpha',
          GITIGNORE_END_MARKER,
          '',
        ].join('\n')
      );

      // Adding a skill under a folder already ignored by user rules is a no-op.
      writeFileSync(join(testDir, '.gitignore'), '.agents/skills/\n.claude/\n');
      const covered = await addPathsToGitignore({
        cwd: testDir,
        paths: [
          { relPath: '.agents/skills/gamma', isDir: true },
          { relPath: '.claude/skills/gamma', isDir: false },
        ],
      });
      expect(covered).toEqual({ status: 'unchanged', added: [], removed: [] });
      expect(readFileSync(join(testDir, '.gitignore'), 'utf-8')).toBe(
        '.agents/skills/\n.claude/\n'
      );
    });
  });
});
