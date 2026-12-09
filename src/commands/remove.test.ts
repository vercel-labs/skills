import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  lstatSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runCli, runCliWithInput } from '../utils/test-utils.js';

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

  describe('with no skills installed', () => {
    it('should show message when no skills found', () => {
      const result = runCli(['remove', '-y'], testDir);
      expect(result.stdout).toContain('No skills found');
      expect(result.stdout).toContain('to remove');
      expect(result.exitCode).toBe(0);
    });

    it('should show error for non-existent skill name', () => {
      const result = runCli(['remove', 'non-existent-skill', '-y'], testDir);
      expect(result.stdout).toContain('No skills found');
      expect(result.exitCode).toBe(0);
    });

    it('should clean stale lock entry even when no skills are installed on disk', () => {
      const lockPath = join(testDir, 'skills-lock.json');
      const lockContent = {
        version: 2,
        skills: {
          'stale-skill': {
            source: 'some-source',
            sourceType: 'github',
            computedHash: 'somehash',
          },
        },
      };
      writeFileSync(lockPath, JSON.stringify(lockContent, null, 2));

      // No skills exist on disk, but stale-skill lingers in the lock file
      const result = runCli(['remove', 'stale-skill', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(result.exitCode).toBe(0);

      const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(updatedLock.skills['stale-skill']).toBeUndefined();
    });

    it('should clean all stale lock entries with --all', () => {
      const lockPath = join(testDir, 'skills-lock.json');
      writeFileSync(
        lockPath,
        JSON.stringify(
          {
            version: 2,
            skills: {
              'stale-skill': {
                source: 'some-source',
                sourceType: 'github',
                computedHash: 'somehash',
              },
            },
          },
          null,
          2
        )
      );

      const result = runCli(['remove', '--all', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(result.exitCode).toBe(0);

      const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(updatedLock.skills['stale-skill']).toBeUndefined();
    });
  });

  it('keeps successful removals quiet and sends warnings and errors to stderr', () => {
    createTestSkill('managed');
    createTestSkill('personal');
    writeProjectLock(['managed']);

    const removed = runCli(['remove', '--all', '--quiet'], testDir);
    expect(removed.exitCode).toBe(0);
    expect(removed.stdout).toBe('');
    expect(removed.stderr).toContain('SKILLS_REMOVE_UNTRACKED_SKIPPED');
    expect(existsSync(join(skillsDir, 'managed'))).toBe(false);
    expect(existsSync(join(skillsDir, 'personal'))).toBe(true);

    const failed = runCli(['remove', 'personal', '--all', '-q'], testDir);
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toContain('SKILLS_REMOVE_ALL_WITH_NAMES');
  });

  it('reports a named quiet removal from an empty project on stderr', () => {
    const result = runCli(['remove', 'missing', '--quiet', '-y'], testDir);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('SKILLS_NO_MATCHING_SKILLS');
  });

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

    it('should remove specific skill by name with -y flag', () => {
      const result = runCli(['remove', 'skill-one', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(result.stdout).toContain('1 skill');

      // Verify skill was removed from canonical location
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(false);

      // Verify other skills still exist
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(true);
      expect(existsSync(join(skillsDir, 'skill-three'))).toBe(true);
    });

    it('rejects unknown options without removing anything', () => {
      const result = runCli(['remove', '--dry-run', 'skill-one', '-y'], testDir);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Unknown option: --dry-run');
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(true);
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(true);
      expect(existsSync(join(skillsDir, 'skill-three'))).toBe(true);
    });

    it('should remove multiple skills by name', () => {
      const result = runCli(['remove', 'skill-one', 'skill-two', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(result.stdout).toContain('2 skill');

      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(false);
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(false);
      expect(existsSync(join(skillsDir, 'skill-three'))).toBe(true);
    });

    it('should remove all skills with --all flag', () => {
      writeProjectLock(['skill-one', 'skill-two', 'skill-three']);
      const result = runCli(['remove', '--all', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(result.stdout).toContain('3 skill');

      // All skills removed
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(false);
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(false);
      expect(existsSync(join(skillsDir, 'skill-three'))).toBe(false);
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

    it('should remove a skill specified with --skill', () => {
      const result = runCli(['remove', '--skill', 'skill-two', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(true);
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(false);
      expect(existsSync(join(skillsDir, 'skill-three'))).toBe(true);
    });

    // 'junction' needs no privileges on Windows and is ignored elsewhere; targets are absolute.
    it('should remove a skill directory that is a symlinked directory (#2679)', () => {
      const sourceDir = createTestSkill('linked-pet', undefined, join(testDir, 'linked-source'));
      const skillLink = join(skillsDir, 'linked-pet');
      symlinkSync(sourceDir, skillLink, 'junction');
      const claudeLink = join(createAgentSkillsDir('.claude'), 'linked-pet');
      symlinkSync(skillLink, claudeLink, 'junction');

      expect(runCli(['list', '--json'], testDir).stdout).toContain('linked-pet');

      const result = runCli(['remove', 'linked-pet', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Successfully removed 1 skill(s)');
      expect(lstatSync(skillLink, { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(claudeLink, { throwIfNoEntry: false })).toBeUndefined();
      // Only the links go; the directory they pointed at is left untouched.
      expect(readFileSync(join(sourceDir, 'SKILL.md'), 'utf-8')).toContain('name: linked-pet');
      expect(runCli(['list', '--json'], testDir).stdout).not.toContain('linked-pet');
    });

    it('should unlink, not delete, a symlinked skill that only exists in an agent dir on --all', () => {
      const sourceDir = createTestSkill('agent-linked', undefined, join(testDir, 'linked-source'));
      const claudeLink = join(createAgentSkillsDir('.claude'), 'agent-linked');
      symlinkSync(sourceDir, claudeLink, 'junction');
      writeProjectLock(['skill-one', 'skill-two', 'skill-three', 'agent-linked']);

      const result = runCli(['remove', '--all', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      // skill-one..three from beforeEach plus the linked one.
      expect(result.stdout).toContain('Successfully removed 4 skill(s)');
      expect(lstatSync(claudeLink, { throwIfNoEntry: false })).toBeUndefined();
      expect(existsSync(join(sourceDir, 'SKILL.md'))).toBe(true);
    });

    it('should ignore a symlink to a directory without SKILL.md', () => {
      const targetDir = join(testDir, 'not-a-skill');
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(join(targetDir, 'README.md'), 'not a skill');
      symlinkSync(targetDir, join(skillsDir, 'not-a-skill'), 'junction');

      const result = runCli(['remove', 'not-a-skill', '-y'], testDir);

      expect(result.stdout).toContain('No matching skills');
      expect(lstatSync(join(skillsDir, 'not-a-skill')).isSymbolicLink()).toBe(true);
    });

    it('should show error for non-existent skill name when skills exist', () => {
      const result = runCli(['remove', 'non-existent', '-y'], testDir);

      expect(result.stdout).toContain('No matching skills');
      expect(result.exitCode).toBe(0);
    });

    it('should remove skill that is missing from disk but exists in local lock file', () => {
      const lockPath = join(testDir, 'skills-lock.json');
      const lockContent = {
        version: 2,
        skills: {
          'stale-skill': {
            source: 'some-source',
            sourceType: 'github',
            computedHash: 'somehash',
          },
        },
      };
      writeFileSync(lockPath, JSON.stringify(lockContent, null, 2));

      // stale-skill is missing from disk, but exists in lock file
      const result = runCli(['remove', 'stale-skill', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(result.stdout).toContain('1 skill');
      expect(result.exitCode).toBe(0);

      // Verify lock file has been updated to remove the skill
      const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(updatedLock.skills['stale-skill']).toBeUndefined();
    });

    it('should remove a sanitized folder using its exact local lock key', () => {
      createTestSkill('ce-review');
      const lockPath = join(testDir, 'skills-lock.json');
      writeFileSync(
        lockPath,
        JSON.stringify(
          {
            version: 2,
            skills: {
              'ce:review': {
                source: 'everyinc/compound-engineering-plugin',
                sourceType: 'github',
                computedHash: 'somehash',
              },
            },
          },
          null,
          2
        )
      );

      const result = runCli(['remove', 'ce:review', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(existsSync(join(skillsDir, 'ce-review'))).toBe(false);

      const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(updatedLock.skills['ce:review']).toBeUndefined();
    });

    it('should be case-insensitive when matching skill names', () => {
      const result = runCli(['remove', 'SKILL-ONE', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(false);
    });

    it('should remove all skills from an exact lock source', () => {
      const lockPath = join(testDir, 'skills-lock.json');
      writeFileSync(
        lockPath,
        JSON.stringify({
          version: 2,
          skills: {
            'skill-one': {
              source: 'mattpocock/skills',
              sourceType: 'github',
              computedHash: 'one',
            },
            'skill-two': {
              source: 'mattpocock/skills',
              ref: 'dev',
              sourceType: 'github',
              computedHash: 'two',
            },
            'skill-three': {
              source: 'other/source',
              sourceType: 'github',
              computedHash: 'three',
            },
          },
        })
      );

      const result = runCli(['remove', 'mattpocock/skills', '-y'], testDir);

      expect(result.stdout).toContain('2 skill');
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(false);
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(false);
      expect(existsSync(join(skillsDir, 'skill-three'))).toBe(true);

      const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(Object.keys(updatedLock.skills)).toEqual(['skill-three']);
    });

    it('should remove only the specified skill and leave others', () => {
      runCli(['remove', 'skill-two', '-y'], testDir);

      // skill-two removed
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(false);

      // Others still exist
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(true);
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

    it('should accept valid agent names', () => {
      // This should not error on agent validation
      const result = runCli(['remove', 'test-skill', '--agent', 'claude-code', '-y'], testDir);
      expect(result.stdout).not.toContain('Invalid agents');
    });

    it('should accept multiple agent names', () => {
      const result = runCli(
        ['remove', 'test-skill', '--agent', 'claude-code', 'cursor', '-y'],
        testDir
      );
      expect(result.stdout).not.toContain('Invalid agents');
    });
  });

  describe('global flag', () => {
    it('should remove a skill from the isolated global home', () => {
      const testHome = join(testDir, 'home');
      const globalSkillDir = createTestSkill(
        'global-skill',
        'A global skill',
        join(testHome, '.agents', 'skills')
      );

      const result = runCli(['remove', 'global-skill', '--global', '-y'], testDir, {
        HOME: testHome,
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Successfully removed');
      expect(existsSync(globalSkillDir)).toBe(false);
    });

    it('should remove a sanitized folder and its exact global lock key', () => {
      const testHome = join(testDir, 'home');
      const globalSkillDir = createTestSkill(
        'ce-review',
        'A plugin skill',
        join(testHome, '.agents', 'skills')
      );
      const lockPath = join(testHome, '.local', 'state', 'skills', '.skill-lock.json');
      mkdirSync(join(testHome, '.local', 'state', 'skills'), { recursive: true });
      writeFileSync(
        lockPath,
        JSON.stringify(
          {
            version: 3,
            skills: {
              'ce:review': {
                source: 'everyinc/compound-engineering-plugin',
                sourceType: 'github',
                sourceUrl: 'https://github.com/everyinc/compound-engineering-plugin',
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

      const result = runCli(['remove', 'ce-review', '--global', '-y'], testDir, {
        HOME: testHome,
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Successfully removed');
      expect(existsSync(globalSkillDir)).toBe(false);

      const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(updatedLock.skills['ce:review']).toBeUndefined();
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

    it('removes a skill tracked in a project lock that lives in home', () => {
      const testHome = join(testDir, 'home');
      const skillDir = createTestSkill('grilling', 'A skill', join(testHome, '.agents', 'skills'));
      const localLockPath = join(testHome, 'skills-lock.json');
      writeFileSync(
        localLockPath,
        JSON.stringify({
          version: 2,
          skills: { grilling: { source: 'mattpocock/skills', sourceType: 'github' } },
        })
      );

      const result = runCli(['remove', 'grilling', '-y'], testHome, { HOME: testHome });

      expect(result.exitCode).toBe(0);
      expect(existsSync(skillDir)).toBe(false);
      expect(JSON.parse(readFileSync(localLockPath, 'utf-8')).skills.grilling).toBeUndefined();
    });
  });

  describe('non-skill directories', () => {
    it('should not offer an agent-internal dot-directory as an installed skill', () => {
      const testHome = join(testDir, 'home');
      createTestSkill('real-skill', 'A real skill', join(testHome, '.agents', 'skills'));

      // Codex ships its own bundled skills in $CODEX_HOME/skills/.system.
      // It is not something this CLI installed, so it must not be removable.
      const codexSystemDir = join(testHome, '.codex', 'skills', '.system');
      mkdirSync(join(codexSystemDir, 'imagegen'), { recursive: true });
      writeFileSync(join(codexSystemDir, '.codex-system-skills.marker'), '');

      const result = runCli(['remove', '.system', '--global', '-y'], testDir, {
        HOME: testHome,
      });

      expect(result.stdout).toContain('Found 1 unique installed skill(s)');
      expect(result.stdout).toContain('No matching skills found');
      expect(result.stdout).not.toContain('Successfully removed');
      expect(existsSync(codexSystemDir)).toBe(true);
    });

    it('should still remove a lock-tracked skill whose SKILL.md is missing', () => {
      // A half-finished install leaves a directory with no SKILL.md, so the
      // folder scan skips it. The lock entry still names it, so it stays
      // removable and both the directory and the entry get cleaned up.
      const brokenDir = join(skillsDir, 'broken-skill');
      mkdirSync(brokenDir, { recursive: true });
      const lockPath = join(testDir, 'skills-lock.json');
      writeFileSync(
        lockPath,
        JSON.stringify(
          {
            version: 2,
            skills: {
              'broken-skill': {
                source: 'some-source',
                sourceType: 'github',
                computedHash: 'somehash',
              },
            },
          },
          null,
          2
        )
      );

      const result = runCli(['remove', 'broken-skill', '-y'], testDir);

      expect(result.stdout).toContain('Successfully removed');
      expect(existsSync(brokenDir)).toBe(false);

      const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(updatedLock.skills['broken-skill']).toBeUndefined();
    });

    it('should ignore directories without a SKILL.md when scanning agent skill dirs', () => {
      createTestSkill('installed-skill');
      writeProjectLock(['installed-skill']);

      // A source repo laid out like `skills/<category>/<skill>/SKILL.md`.
      // `skills/` is also OpenClaw's project install dir, so it gets scanned.
      mkdirSync(join(testDir, 'skills', 'templates'), { recursive: true });
      writeFileSync(join(testDir, 'skills', 'templates', 'base.md'), 'authoring template');
      mkdirSync(join(testDir, 'skills', '.experimental', 'wip-skill'), { recursive: true });

      const result = runCli(['remove', '--all'], testDir);

      expect(result.stdout).toContain('Found 1 unique installed skill(s)');
      expect(existsSync(join(testDir, 'skills', 'templates', 'base.md'))).toBe(true);
      expect(existsSync(join(testDir, 'skills', '.experimental', 'wip-skill'))).toBe(true);
      expect(existsSync(join(skillsDir, 'installed-skill'))).toBe(false);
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

    it('removes nothing and does not error when no skill is tracked', () => {
      const mineDir = createTestSkill('mine');

      const result = runCli(['remove', '--all', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('Skipped 1 untracked skill(s)');
      expect(result.stdout).toContain('No lock-tracked skills found to remove');
      expect(existsSync(join(mineDir, 'SKILL.md'))).toBe(true);
    });

    it('still removes an untracked skill by name', () => {
      const mineDir = createTestSkill('mine');
      writeProjectLock(['tracked-skill']);
      createTestSkill('tracked-skill');

      const result = runCli(['remove', 'mine', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Successfully removed 1 skill(s)');
      expect(existsSync(mineDir)).toBe(false);
      expect(existsSync(join(skillsDir, 'tracked-skill'))).toBe(true);
      expect(readProjectLockKeys()).toEqual(['tracked-skill']);
    });
  });

  // OpenClaw's project dir is a bare `skills/`, the natural home of a skills
  // repo's own sources, so a real directory there is only deleted when it is
  // provably a copy the CLI installed (#1771).
  describe('plain agent dirs that double as source folders (#1771)', () => {
    it("remove --all keeps the repo's own skills/<name> source after installing it", () => {
      const sourceDir = createTestSkill('my-skill', 'repo-owned source', join(testDir, 'skills'));
      writeFileSync(join(sourceDir, 'notes.md'), 'uncommitted work in progress');

      const add = runCli(['add', '.', '-a', 'claude-code', '-y'], testDir);
      expect(add.exitCode).toBe(0);
      expect(readProjectLockKeys()).toEqual(['my-skill']);

      const result = runCli(['remove', '--all', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Successfully removed 1 skill(s)');
      expect(result.stdout + result.stderr).toContain(`Kept ${sourceDir}`);
      expect(readFileSync(join(sourceDir, 'notes.md'), 'utf-8')).toBe(
        'uncommitted work in progress'
      );
      expect(
        lstatSync(join(testDir, '.claude', 'skills', 'my-skill'), { throwIfNoEntry: false })
      ).toBeUndefined();
      expect(existsSync(join(skillsDir, 'my-skill'))).toBe(false);
      expect(readProjectLockKeys()).toEqual([]);
    });

    it('keeps a user directory that shares its name with a lock-tracked skill', () => {
      createTestSkill('shared-name');
      writeProjectLock(['shared-name']);
      const userDir = createTestSkill('shared-name', 'my own skill', join(testDir, 'skills'));

      const result = runCli(['remove', 'shared-name', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain(`Kept ${userDir}`);
      expect(existsSync(join(userDir, 'SKILL.md'))).toBe(true);
      expect(existsSync(join(skillsDir, 'shared-name'))).toBe(false);
      expect(readProjectLockKeys()).toEqual([]);
    });

    it('removes an unmodified OpenClaw copy install', () => {
      const sourceRoot = join(testDir, 'vendor');
      createTestSkill('copied-skill', 'from elsewhere', sourceRoot);
      const add = runCli(['add', sourceRoot, '-a', 'openclaw', '--copy', '-y'], testDir);
      expect(add.exitCode).toBe(0);
      const copyDir = join(testDir, 'skills', 'copied-skill');
      expect(lstatSync(copyDir).isDirectory()).toBe(true);

      const result = runCli(['remove', 'copied-skill', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('Kept');
      expect(existsSync(copyDir)).toBe(false);
      expect(existsSync(join(sourceRoot, 'copied-skill', 'SKILL.md'))).toBe(true);
    });

    it('keeps an OpenClaw copy install that was edited after install', () => {
      const sourceRoot = join(testDir, 'vendor');
      createTestSkill('copied-skill', 'from elsewhere', sourceRoot);
      runCli(['add', sourceRoot, '-a', 'openclaw', '--copy', '-y'], testDir);
      const copyDir = join(testDir, 'skills', 'copied-skill');
      writeFileSync(join(copyDir, 'local-edit.md'), 'edited in place');

      const result = runCli(['remove', 'copied-skill', '-y'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain(`Kept ${copyDir}`);
      expect(existsSync(join(copyDir, 'local-edit.md'))).toBe(true);
    });
  });

  describe('command aliases', () => {
    beforeEach(() => {
      createTestSkill('alias-test-skill');
    });

    it('should support "rm" alias', () => {
      const result = runCli(['rm', 'alias-test-skill', '-y'], testDir);
      expect(result.stdout).toContain('Successfully removed');
      expect(result.exitCode).toBe(0);
    });

    it('should support "r" alias', () => {
      const result = runCli(['r', 'alias-test-skill', '-y'], testDir);
      expect(result.stdout).toContain('Successfully removed');
      expect(result.exitCode).toBe(0);
    });
  });

  describe('edge cases', () => {
    it('should handle skill names with special characters', () => {
      createTestSkill('skill-with-dashes');
      createTestSkill('skill_with_underscores');

      const result = runCli(['remove', 'skill-with-dashes', '-y'], testDir);
      expect(result.stdout).toContain('Successfully removed');
      expect(existsSync(join(skillsDir, 'skill-with-dashes'))).toBe(false);
      expect(existsSync(join(skillsDir, 'skill_with_underscores'))).toBe(true);
    });

    it('should handle removing last remaining skill', () => {
      createTestSkill('last-skill');

      const result = runCli(['remove', 'last-skill', '-y'], testDir);
      expect(result.stdout).toContain('Successfully removed');
      expect(result.stdout).toContain('1 skill');

      // Directory should be empty or removed
      const remaining = readdirSync(skillsDir);
      expect(remaining.length).toBe(0);
    });

    it('should handle directory without SKILL.md file', () => {
      // Create a directory without SKILL.md
      const invalidSkillDir = join(skillsDir, 'invalid-skill');
      mkdirSync(invalidSkillDir, { recursive: true });
      writeFileSync(join(invalidSkillDir, 'README.md'), 'Just a readme');

      createTestSkill('valid-skill');

      const result = runCli(['remove', 'valid-skill', '-y'], testDir);
      expect(result.stdout).toContain('Successfully removed');

      // Invalid directory should still be removed
      expect(existsSync(join(skillsDir, 'invalid-skill'))).toBe(true);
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

    it('should show help with -h', () => {
      const result = runCli(['remove', '-h'], testDir);
      expect(result.stdout).toContain('Usage');
      expect(result.exitCode).toBe(0);
    });
  });

  describe('option parsing', () => {
    beforeEach(() => {
      createTestSkill('parse-test-skill');
    });

    it('should parse -g as global', () => {
      const result = runCli(['remove', 'parse-test-skill', '-g', '-y'], testDir);
      expect(result.stdout).not.toContain('error');
      expect(result.stdout).not.toContain('unrecognized');
    });

    it('should parse --yes flag', () => {
      const result = runCli(['remove', 'parse-test-skill', '--yes'], testDir);
      expect(result.exitCode).toBe(0);
    });

    it('should parse -a as agent', () => {
      const result = runCli(['remove', 'parse-test-skill', '-a', 'claude-code', '-y'], testDir);
      expect(result.stdout).not.toContain('Invalid agents');
    });

    it('should handle multiple values for --agent', () => {
      const result = runCli(
        ['remove', 'parse-test-skill', '--agent', 'claude-code', 'cursor', '-y'],
        testDir
      );
      expect(result.stdout).not.toContain('Invalid agents');
    });
  });
});

describe('remove -a with a subset of agents', { timeout: 30000 }, () => {
  let testDir: string;
  let fakeHome: string;

  // Both agents are detected from directories under HOME, so the test drives
  // HOME rather than relying on whatever is installed on the host.
  beforeEach(() => {
    testDir = join(tmpdir(), `skills-remove-subset-${Date.now()}`);
    fakeHome = join(testDir, 'home');
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('keeps the lock entry when another agent still uses the skill', () => {
    const project = join(testDir, 'project');
    const skillName = 'shared-skill';

    // Canonical copy — also codex's project skills dir.
    const canonical = join(project, '.agents', 'skills', skillName);
    mkdirSync(canonical, { recursive: true });
    writeFileSync(
      join(canonical, 'SKILL.md'),
      `---\nname: ${skillName}\ndescription: shared between two agents\n---\n`
    );

    // Claude Code's own copy, the one being removed.
    const claudeCopy = join(project, '.claude', 'skills', skillName);
    mkdirSync(claudeCopy, { recursive: true });
    writeFileSync(
      join(claudeCopy, 'SKILL.md'),
      `---\nname: ${skillName}\ndescription: shared between two agents\n---\n`
    );

    const lockPath = join(project, 'skills-lock.json');
    writeFileSync(
      lockPath,
      JSON.stringify(
        {
          version: 2,
          skills: {
            [skillName]: {
              source: 'owner/repo',
              sourceType: 'github',
              computedHash: 'somehash',
            },
          },
        },
        null,
        2
      )
    );

    const result = runCli(['remove', skillName, '-a', 'claude-code', '-y'], project, {
      HOME: fakeHome,
    });

    expect(result.exitCode).toBe(0);
    // Claude Code's copy goes, codex keeps working.
    expect(existsSync(claudeCopy)).toBe(false);
    expect(existsSync(canonical)).toBe(true);

    // The skill is still installed, so it must still be updatable.
    const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
    expect(updatedLock.skills[skillName]).toBeDefined();
  });

  it('removes canonical copy and lock entry when -g -a targets a canonical agent and Pi is detected (#2956)', () => {
    const skillName = 'webapp-testing';
    mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true });

    const canonical = join(fakeHome, '.agents', 'skills', skillName);
    mkdirSync(canonical, { recursive: true });
    writeFileSync(
      join(canonical, 'SKILL.md'),
      `---\nname: ${skillName}\ndescription: shared skill\n---\n`
    );

    const claudeDir = join(fakeHome, '.claude', 'skills');
    mkdirSync(claudeDir, { recursive: true });
    const claudeLink = join(claudeDir, skillName);
    symlinkSync(canonical, claudeLink, 'junction');

    const lockDir = join(fakeHome, '.local', 'state', 'skills');
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, '.skill-lock.json');
    writeFileSync(
      lockPath,
      JSON.stringify(
        {
          version: 3,
          skills: {
            [skillName]: {
              source: 'anthropics/skills',
              sourceType: 'github',
              sourceUrl: 'https://github.com/anthropics/skills',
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

    const result = runCli(
      ['remove', skillName, '-g', '-a', 'claude-code', '-a', 'codex', '-y'],
      fakeHome,
      { HOME: fakeHome }
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Successfully removed 1 skill(s)');
    expect(existsSync(claudeLink)).toBe(false);
    expect(existsSync(canonical)).toBe(false);

    const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
    expect(updatedLock.skills[skillName]).toBeUndefined();
  });

  it('reports keeping canonical copy when another non-canonical agent still uses the skill (#2956)', () => {
    const skillName = 'webapp-testing';
    mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true });
    mkdirSync(join(fakeHome, '.codeium', 'windsurf'), { recursive: true });

    const canonical = join(fakeHome, '.agents', 'skills', skillName);
    mkdirSync(canonical, { recursive: true });
    writeFileSync(
      join(canonical, 'SKILL.md'),
      `---\nname: ${skillName}\ndescription: shared skill\n---\n`
    );

    const claudeDir = join(fakeHome, '.claude', 'skills');
    mkdirSync(claudeDir, { recursive: true });
    const claudeLink = join(claudeDir, skillName);
    symlinkSync(canonical, claudeLink, 'junction');

    const windsurfDir = join(fakeHome, '.codeium', 'windsurf', 'skills');
    mkdirSync(windsurfDir, { recursive: true });
    const windsurfLink = join(windsurfDir, skillName);
    symlinkSync(canonical, windsurfLink, 'junction');

    const lockDir = join(fakeHome, '.local', 'state', 'skills');
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, '.skill-lock.json');
    writeFileSync(
      lockPath,
      JSON.stringify(
        {
          version: 3,
          skills: {
            [skillName]: {
              source: 'anthropics/skills',
              sourceType: 'github',
              sourceUrl: 'https://github.com/anthropics/skills',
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

    const result = runCli(
      ['remove', skillName, '-g', '-a', 'claude-code', '-a', 'codex', '-y'],
      fakeHome,
      { HOME: fakeHome }
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('Successfully removed');
    expect(result.stdout).toContain('kept canonical copy (still used by Windsurf)');
    expect(existsSync(claudeLink)).toBe(false);
    expect(existsSync(windsurfLink)).toBe(true);
    expect(existsSync(canonical)).toBe(true);

    const updatedLock = JSON.parse(readFileSync(lockPath, 'utf-8'));
    expect(updatedLock.skills[skillName]).toBeDefined();
  });

  it('sanitizes terminal escapes from lock keys in the kept-canonical-copy log line', () => {
    const poisonedKey = '\x1b]52;c;cHdu\x07evil-skill';
    const sanitizedDir = '52-c-chdu-evil-skill';
    const projectDir = join(fakeHome, 'project');
    mkdirSync(join(fakeHome, '.codeium', 'windsurf'), { recursive: true });
    mkdirSync(join(projectDir, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(projectDir, '.windsurf', 'skills'), { recursive: true });

    const canonical = join(projectDir, '.agents', 'skills', sanitizedDir);
    mkdirSync(canonical, { recursive: true });
    writeFileSync(
      join(canonical, 'SKILL.md'),
      `---\nname: ${sanitizedDir}\ndescription: shared skill\n---\n`
    );
    symlinkSync(canonical, join(projectDir, '.claude', 'skills', sanitizedDir), 'junction');
    symlinkSync(canonical, join(projectDir, '.windsurf', 'skills', sanitizedDir), 'junction');
    writeFileSync(
      join(projectDir, 'skills-lock.json'),
      JSON.stringify({
        version: 2,
        skills: {
          [poisonedKey]: {
            source: 'owner/repo',
            sourceType: 'github',
            computedHash: 'abc123',
          },
        },
      })
    );

    const result = runCli(
      ['remove', '--all', '-a', 'claude-code', '-a', 'codex', '-y'],
      projectDir,
      {
        HOME: fakeHome,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('\x1b]52;');
    expect(result.stdout).toContain('kept canonical copy (still used by Windsurf)');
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

    it('does not delete the canonical skill through the symlinked parent directory', () => {
      const result = runCli(
        ['remove', skillName, '--global', '-a', 'antigravity', '-y'],
        fakeHome,
        { HOME: fakeHome }
      );

      expect(result.exitCode).toBe(0);
      expect(existsSync(join(fakeHome, '.agents', 'skills', skillName))).toBe(true);
      expect(existsSync(join(fakeHome, '.agents', 'skills', skillName, 'SKILL.md'))).toBe(true);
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

    it('still removes a per-skill symlink that points at the canonical skill', () => {
      const claudeSkillsDir = join(fakeHome, '.claude', 'skills');
      rmSync(join(claudeSkillsDir, skillName), { recursive: true, force: true });
      symlinkSync(join(fakeHome, '.agents', 'skills', skillName), join(claudeSkillsDir, skillName));

      const result = runCli(
        ['remove', skillName, '--global', '-a', 'claude-code', '-y'],
        fakeHome,
        {
          HOME: fakeHome,
        }
      );

      expect(result.exitCode).toBe(0);
      expect(
        lstatSync(join(claudeSkillsDir, skillName), { throwIfNoEntry: false })
      ).toBeUndefined();
      expect(existsSync(join(fakeHome, '.agents', 'skills', skillName))).toBe(true);
    });
  }
);
