import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, runCliWithInput } from '../utils/test-utils.js';
import { resolveSkillsToRemove } from './remove.ts';

describe('remove command', { timeout: 30000 }, () => {
  let testDir: string;
  let skillsDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-remove-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    // Create .agents/skills directory (canonical location)
    skillsDir = join(testDir, '.agents', 'skills');
    mkdirSync(skillsDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  function createTestSkill(
    name: string,
    description = `A test skill called ${name}`,
    targetSkillsDir = skillsDir
  ): string {
    const skillDir = join(targetSkillsDir, name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: ${name}
description: ${description}
---

# ${name}

This is a test skill.
`
    );
    return skillDir;
  }

  function createAgentSkillsDir(agentName: string) {
    const agentSkillsDir = join(testDir, agentName, 'skills');
    mkdirSync(agentSkillsDir, { recursive: true });
    return agentSkillsDir;
  }

  function writeProjectLock(names: string[]) {
    const skills = Object.fromEntries(
      names.map((name) => [
        name,
        { source: `example/${name}`, sourceType: 'github', computedHash: 'somehash' },
      ])
    );
    writeFileSync(join(testDir, 'skills-lock.json'), JSON.stringify({ version: 2, skills }));
  }

  function readProjectLockKeys(): string[] {
    return Object.keys(JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8')).skills);
  }

  function createSymlink(skillName: string, targetDir: string) {
    const skillPath = join(skillsDir, skillName);
    const linkPath = join(targetDir, skillName);
    try {
      // Create relative symlink
      const relativePath = join('..', '..', '.agents', 'skills', skillName);
      const { symlinkSync } = require('fs');
      symlinkSync(relativePath, linkPath);
    } catch {
      // Skip if symlinks aren't supported
    }
  }

  it('keeps the selected skill visible before an interactive quiet confirmation', () => {
    createTestSkill('managed');
    writeProjectLock(['managed']);

    const result = runCliWithInput(['remove', 'managed', '--quiet'], 'n', testDir);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Are you sure');
    expect(result.stderr).toContain('managed');
    expect(existsSync(join(skillsDir, 'managed/SKILL.md'))).toBe(true);
  });

  describe('with skills installed', () => {
    beforeEach(() => {
      createTestSkill('skill-one', 'First test skill');
      createTestSkill('skill-two', 'Second test skill');
      createTestSkill('skill-three', 'Third test skill');

      // Create symlinks in agent directories
      const claudeSkillsDir = createAgentSkillsDir('.claude');
      createSymlink('skill-one', claudeSkillsDir);
      createSymlink('skill-two', claudeSkillsDir);

      const clineSkillsDir = createAgentSkillsDir('.cline');
      createSymlink('skill-one', clineSkillsDir);
      createSymlink('skill-three', clineSkillsDir);
    });

    it('should refuse --all combined with a named skill (mass-delete footgun)', () => {
      const result = runCli(['remove', '--skill', 'skill-one', '--all', '-y'], testDir);

      expect(result.stdout + result.stderr).toContain(
        'Cannot combine --all with specific skill names'
      );
      expect(result.exitCode).toBe(1);

      // Named skill and siblings must still be present
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(true);
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(true);
      expect(existsSync(join(skillsDir, 'skill-three'))).toBe(true);
    });

    it('should list skills to remove before confirmation', () => {
      // Answer 'n' to cancel the confirmation prompt
      const result = runCliWithInput(['remove', 'skill-one', 'skill-two'], 'n', testDir);

      // Should show the skills that will be removed
      expect(result.stdout).toContain('Skills to remove');
      expect(result.stdout).toContain('skill-one');
      expect(result.stdout).toContain('skill-two');
      expect(result.stdout).toContain('uninstall');

      // Skills should NOT be removed since we cancelled
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(true);
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(true);
    });

    it('prints one JSON array of removed, missing, and skipped skills with --json', () => {
      writeProjectLock(['skill-one']);

      const result = runCli(['remove', 'skill-one', 'no-such-skill', '--json', '-y'], testDir);

      expect(result.exitCode).toBe(1);
      const entries = JSON.parse(result.stdout);
      expect(entries).toEqual([
        {
          name: 'no-such-skill',
          status: 'not_found',
          error: 'No matching skills found for: no-such-skill',
          code: 'SKILLS_NO_MATCHING_SKILLS',
        },
        expect.objectContaining({
          name: 'skill-one',
          status: 'removed',
          source: 'example/skill-one',
          sourceType: 'github',
          path: expect.stringContaining('skill-one'),
          scope: 'project',
          agents: expect.arrayContaining(['Claude Code']),
          keptByAgents: [],
        }),
      ]);
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(false);
      expect(readProjectLockKeys()).toEqual([]);

      const allResult = runCli(['remove', '--all', '--json'], testDir);
      expect(allResult.exitCode).toBe(0);
      expect(JSON.parse(allResult.stdout)).toEqual([
        {
          name: 'skill-three',
          status: 'skipped',
          reason: 'Not recorded in the lock file',
          code: 'SKILLS_REMOVE_UNTRACKED_SKIPPED',
        },
        {
          name: 'skill-two',
          status: 'skipped',
          reason: 'Not recorded in the lock file',
          code: 'SKILLS_REMOVE_UNTRACKED_SKIPPED',
        },
      ]);
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(true);
      expect(existsSync(join(skillsDir, 'skill-three'))).toBe(true);
    });

    it('fails in JSON for missing -y, missing skill names, or --quiet with --json', () => {
      for (const [args, expected] of [
        [
          ['skill-one'],
          {
            status: 'failed',
            error: 'The --json flag requires --yes (or --all) to run non-interactively.',
          },
        ],
        [
          ['-y'],
          {
            status: 'failed',
            error: 'The --json flag requires skill names or --all.',
          },
        ],
        [
          ['skill-one', '-q'],
          {
            status: 'failed',
            error: '--quiet must be used without --json',
            code: 'SKILLS_INVALID_OPTION_VALUE',
          },
        ],
      ] as const) {
        const result = runCli(['remove', ...args, '--json'], testDir);

        expect(result.exitCode).toBe(1);
        expect(JSON.parse(result.stdout)).toEqual([expected]);
        if ('code' in expected) {
          expect(result.stderr).toContain(expected.code);
        }
      }
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(true);
    });
  });

  describe('agent filtering', () => {
    beforeEach(() => {
      createTestSkill('test-skill');
      createAgentSkillsDir('.claude');
      createAgentSkillsDir('.cline');
    });

    it('should show error for invalid agent name', () => {
      const result = runCli(['remove', 'test-skill', '--agent', 'invalid-agent', '-y'], testDir);

      expect(result.stdout).toContain('Invalid agents');
      expect(result.stdout).toContain('invalid-agent');
      expect(result.stdout).toContain('Valid agents');
      expect(result.exitCode).toBe(1);
    });
  });

  describe('home directory without -g (#2469)', () => {
    it('refuses to remove a globally tracked skill and points to -g', () => {
      const testHome = join(testDir, 'home');
      const skillDir = createTestSkill('grilling', 'A skill', join(testHome, '.agents', 'skills'));
      const lockPath = join(testHome, '.local', 'state', 'skills', '.skill-lock.json');
      mkdirSync(join(lockPath, '..'), { recursive: true });
      const lock = JSON.stringify({
        version: 3,
        skills: {
          grilling: {
            source: 'mattpocock/skills',
            sourceType: 'github',
            sourceUrl: 'https://github.com/mattpocock/skills',
            skillFolderHash: 'somehash',
            installedAt: '2026-10-01T00:00:00.000Z',
            updatedAt: '2026-10-01T00:00:00.000Z',
          },
        },
      });
      writeFileSync(lockPath, lock);

      const result = runCli(['remove', 'grilling', '-y'], testHome, { HOME: testHome });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('skills remove grilling -g');
      expect(existsSync(skillDir)).toBe(true);
      expect(readFileSync(lockPath, 'utf-8')).toBe(lock);
    });
  });

  // #604 / #2560 TASK04: `--all` only removes lock-tracked skills, in project scope too.
  describe('--all lockfile ownership (project scope)', () => {
    it('removes tracked and lock-only entries, skips untracked dirs', () => {
      const trackedDir = createTestSkill('tracked-skill');
      const claudeSkillsDir = createAgentSkillsDir('.claude');
      const claudeLink = join(claudeSkillsDir, 'tracked-skill');
      symlinkSync(trackedDir, claudeLink, 'junction');
      const mineDir = createTestSkill('mine');
      const otherDir = createTestSkill('other-mine', undefined, claudeSkillsDir);
      writeProjectLock(['tracked-skill', 'stale-skill']);

      const result = runCli(['remove', '--all', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Successfully removed 2 skill(s)');
      expect(result.stdout + result.stderr).toContain(
        'Skipped 2 untracked skill(s) not recorded in the lock file: mine, other-mine'
      );
      expect(existsSync(trackedDir)).toBe(false);
      expect(lstatSync(claudeLink, { throwIfNoEntry: false })).toBeUndefined();
      expect(existsSync(join(mineDir, 'SKILL.md'))).toBe(true);
      expect(existsSync(join(otherDir, 'SKILL.md'))).toBe(true);
      expect(readProjectLockKeys()).toEqual([]);
    });
  });

  // Plain agent dirs like AstrBot's `data/skills` are only deleted when they are
  // provably a copy the CLI installed (#1771).
  describe('plain agent dirs that double as source folders (#1771)', () => {
    it('removes an unmodified AstrBot copy install', () => {
      const sourceRoot = join(testDir, 'vendor');
      createTestSkill('copied-skill', 'from elsewhere', sourceRoot);
      const add = runCli(['add', sourceRoot, '-a', 'astrbot', '--copy', '-y'], testDir);
      expect(add.exitCode).toBe(0);
      const copyDir = join(testDir, 'data', 'skills', 'copied-skill');
      expect(lstatSync(copyDir).isDirectory()).toBe(true);

      const result = runCli(['remove', 'copied-skill', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('Kept');
      expect(existsSync(copyDir)).toBe(false);
      expect(existsSync(join(sourceRoot, 'copied-skill', 'SKILL.md'))).toBe(true);
    });
  });

  describe('help and info', () => {
    it('should show help with --help', () => {
      const result = runCli(['remove', '--help'], testDir);
      expect(result.stdout).toContain('Usage');
      expect(result.stdout).toContain('remove');
      expect(result.stdout).toContain('--global');
      expect(result.stdout).toContain('--agent');
      expect(result.stdout).toContain('--yes');
      expect(result.exitCode).toBe(0);
    });
  });
});

describe(
  'remove -g when an agent directory is a symlink to the canonical dir',
  {
    timeout: 30000,
  },
  () => {
    let testDir: string;
    let fakeHome: string;
    const skillName = 'mirrored-skill';

    // Antigravity's global skills dir may be a symlink to ~/.agents/skills. The
    // per-agent entry then resolves to the canonical skill through the parent
    // symlink, so removing it recursively would delete the canonical skill.
    beforeEach(() => {
      testDir = join(tmpdir(), `skills-remove-mirror-${Date.now()}`);
      fakeHome = join(testDir, 'home');
      mkdirSync(join(fakeHome, '.gemini', 'antigravity'), { recursive: true });
      mkdirSync(join(fakeHome, '.gemini', 'config'), { recursive: true });
      mkdirSync(join(fakeHome, '.claude'), { recursive: true });

      const canonicalSkillsDir = join(fakeHome, '.agents', 'skills');
      mkdirSync(canonicalSkillsDir, { recursive: true });
      symlinkSync(canonicalSkillsDir, join(fakeHome, '.gemini', 'config', 'skills'));

      const canonical = join(canonicalSkillsDir, skillName);
      mkdirSync(canonical, { recursive: true });
      writeFileSync(
        join(canonical, 'SKILL.md'),
        `---\nname: ${skillName}\ndescription: mirrored through a symlinked agent dir\n---\n`
      );

      // A second agent keeps the skill installed, so the canonical cleanup at the
      // end of the removal loop must stay out of the way of this assertion.
      const claudeCopy = join(fakeHome, '.claude', 'skills', skillName);
      mkdirSync(claudeCopy, { recursive: true });
      writeFileSync(
        join(claudeCopy, 'SKILL.md'),
        `---\nname: ${skillName}\ndescription: mirrored through a symlinked agent dir\n---\n`
      );

      mkdirSync(join(fakeHome, '.local', 'state', 'skills'), { recursive: true });
      writeFileSync(
        join(fakeHome, '.local', 'state', 'skills', '.skill-lock.json'),
        JSON.stringify(
          {
            version: 3,
            skills: {
              [skillName]: {
                source: 'owner/repo',
                sourceType: 'github',
                sourceUrl: 'https://github.com/owner/repo',
                skillFolderHash: 'somehash',
                installedAt: '2026-07-01T00:00:00.000Z',
                updatedAt: '2026-07-01T00:00:00.000Z',
              },
            },
          },
          null,
          2
        )
      );
    });

    afterEach(() => {
      if (existsSync(testDir)) {
        rmSync(testDir, { recursive: true, force: true });
      }
    });

    it('does not unlink a canonical skill that is itself a symlink', () => {
      const canonical = join(fakeHome, '.agents', 'skills', skillName);
      const source = join(testDir, 'dotfiles', skillName);
      mkdirSync(join(testDir, 'dotfiles'));
      renameSync(canonical, source);
      symlinkSync(source, canonical);

      const result = runCli(
        ['remove', skillName, '--global', '-a', 'antigravity', '-y'],
        fakeHome,
        { HOME: fakeHome }
      );

      expect(result.exitCode).toBe(0);
      expect(lstatSync(canonical, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
      expect(existsSync(join(source, 'SKILL.md'))).toBe(true);
    });

    it('removes a symlinked canonical skill without touching its target once no agent uses it', () => {
      const canonical = join(fakeHome, '.agents', 'skills', skillName);
      const source = join(testDir, 'dotfiles', skillName);
      mkdirSync(join(testDir, 'dotfiles'));
      renameSync(canonical, source);
      symlinkSync(source, canonical);

      const result = runCli(['remove', skillName, '--global', '-y'], fakeHome, { HOME: fakeHome });

      expect(result.exitCode).toBe(0);
      expect(lstatSync(canonical, { throwIfNoEntry: false })).toBeUndefined();
      expect(existsSync(join(source, 'SKILL.md'))).toBe(true);
    });

    it('remove --all --global removes nothing when no global skills are tracked (#604)', () => {
      const fakeHome = join(testDir, 'home-untracked-global');
      const manualDir = join(fakeHome, '.agents', 'skills', 'manual-skill');
      mkdirSync(manualDir, { recursive: true });
      writeFileSync(
        join(manualDir, 'SKILL.md'),
        '---\nname: manual-skill\ndescription: manual-skill skill\n---\n\n# manual-skill\n'
      );
      const project = join(testDir, 'project-untracked-global');
      mkdirSync(project, { recursive: true });

      const result = runCli(['remove', '--all', '--global', '-y'], project, { HOME: fakeHome });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('No globally managed skills found to remove');
      expect(result.stdout + result.stderr).toContain('Skipped 1 untracked skill(s)');
      expect(existsSync(manualDir)).toBe(true);
    });
  }
);

describe('resolveSkillsToRemove', () => {
  it('prefers exact lock keys over sanitized collisions and exact source names over unrelated skills', () => {
    expect(resolveSkillsToRemove(['ce:review'], ['ce-review'], ['ce:review', 'ce-review'])).toEqual(
      ['ce:review']
    );
    expect(resolveSkillsToRemove(['ce-review'], ['ce-review'], ['ce:review'])).toEqual([
      'ce:review',
    ]);
    expect(
      resolveSkillsToRemove(
        ['acme/tools'],
        ['acme-tools', 'lint', 'fmt'],
        ['acme-tools', 'lint', 'fmt'],
        { 'acme-tools': 'other/repo', lint: 'acme/tools', fmt: 'acme/tools' }
      )
    ).toEqual(['lint', 'fmt']);
  });
});
