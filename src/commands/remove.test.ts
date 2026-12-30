import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, runCliWithInput } from '../utils/test-utils.js';
import { removeInstalledSkills, resolveSkillsToRemove } from './remove.ts';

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

  function writeProjectLock(names: string[], cwd = testDir) {
    const skills = Object.fromEntries(
      names.map((name) => [
        name,
        { source: `example/${name}`, sourceType: 'github', computedHash: 'somehash' },
      ])
    );
    writeFileSync(join(cwd, 'skills-lock.json'), JSON.stringify({ version: 2, skills }));
  }

  function readProjectSkills(cwd = testDir) {
    return JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf-8')).skills;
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
    expect(result.stdout).toContain('Remove 1 skill?');
    expect(result.stderr).toContain('managed');
    expect(existsSync(join(skillsDir, 'managed/SKILL.md'))).toBe(true);
  });

  it('keeps the folder and lock intact when two locked names share a folder', () => {
    const file = join(createTestSkill('code-review'), 'SKILL.md');
    createTestSkill('other');
    writeProjectLock(['Code Review', 'code-review', 'other']);
    const lock = join(testDir, 'skills-lock.json');
    const before = readFileSync(lock, 'utf8');
    const installed = readFileSync(file, 'utf8');

    for (const args of [['other', 'Code Review'], ['example/code-review'], ['--all']]) {
      const result = runCli(['remove', ...args, '-y'], testDir);
      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('SKILLS_INSTALL_NAME_COLLISION');
      expect(readFileSync(lock, 'utf8')).toBe(before);
      expect(readFileSync(file, 'utf8')).toBe(installed);
      expect(existsSync(join(skillsDir, 'other'))).toBe(true);
    }

    expect(runCli(['remove', 'other', '-y'], testDir).exitCode).toBe(0);
    expect(Object.keys(readProjectSkills())).toEqual(['Code Review', 'code-review']);
  });

  it('keeps a flat subagent copy tracked but drops missing and unrelated targets', async () => {
    const names = ['present', 'missing', 'unrelated'];
    for (const name of names) createTestSkill(name);
    writeProjectLock(names);
    const skills = readProjectSkills();
    for (const name of names) skills[name].subagents = ['reviewer'];
    writeFileSync(join(testDir, 'skills-lock.json'), JSON.stringify({ version: 2, skills }));

    const dir = createAgentSkillsDir('agent/subagents/reviewer');
    writeFileSync(join(dir, 'present.md'), '# Present');
    createTestSkill('unrelated', undefined, createAgentSkillsDir('agent/subagents/other'));

    const results = await removeInstalledSkills(names, {
      global: false,
      cwd: testDir,
      targetAgents: ['universal'],
    });
    expect(results.map((result) => result.success)).toEqual([true, true, true]);
    expect(readProjectSkills()).toEqual({ present: skills.present });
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
      expect(result.stdout).toContain('Remove 2 skills?');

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
      expect(Object.keys(readProjectSkills())).toEqual([]);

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

    it('reports names that are not installed, removes the others, and exits 1', () => {
      const partial = runCli(['remove', 'skill-one', 'skil-two', '-y'], testDir);

      expect(partial.exitCode).toBe(1);
      expect(partial.stdout).toContain('No matching skills found for: skil-two');
      expect(partial.stdout).toContain('Removed 1 skill');
      expect(existsSync(join(skillsDir, 'skill-one'))).toBe(false);
      expect(existsSync(join(skillsDir, 'skill-two'))).toBe(true);

      const none = runCli(['remove', 'skil-two', '-y'], testDir);
      expect(none.exitCode).toBe(1);
      expect(none.stdout).toContain('No matching skills found for: skil-two');

      const emptyProject = join(testDir, 'empty');
      mkdirSync(emptyProject);
      const empty = runCli(['remove', 'skil-two', '-y'], emptyProject);
      expect(empty.exitCode).toBe(1);
      expect(empty.stdout).toContain('No matching skills found for: skil-two');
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

  describe('targeted removal of a shared skill', () => {
    let project: string;
    let home: string;

    beforeEach(() => {
      project = join(testDir, 'project');
      home = join(testDir, 'home');
      mkdirSync(project);
      mkdirSync(home);
      createTestSkill('alpha', 'Test alpha', testDir);
    });

    it.each([false, true])('keeps the Claude link readable (detected: %s)', (detected) => {
      if (detected) mkdirSync(join(home, '.claude'));
      const env = { HOME: home };
      const add = runCli(['add', '../alpha', '-a', 'codex', 'claude-code', '-y'], project, env);
      expect(add.exitCode).toBe(0);

      const canonical = join(project, '.agents/skills/alpha');
      const link = join(project, '.claude/skills/alpha');
      const content = readFileSync(join(testDir, 'alpha/SKILL.md'), 'utf8');
      const entry = readProjectSkills(project).alpha;
      expect(entry).toBeDefined();
      function checkInstallation() {
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        if (process.platform !== 'win32')
          expect(readlinkSync(link)).toBe('../../.agents/skills/alpha');
        expect(readFileSync(join(link, 'SKILL.md'), 'utf8')).toBe(content);
        expect(readFileSync(join(canonical, 'SKILL.md'), 'utf8')).toBe(content);
      }
      checkInstallation();

      const result = runCli(['remove', 'alpha', '-a', 'codex', '-y'], project, env);
      expect(result.exitCode).toBe(0);
      checkInstallation();
      expect(readProjectSkills(project).alpha).toEqual(entry);
    });

    it('keeps skills reached through an undetected agent’s linked skills directory', () => {
      const shared = join(project, '.agents/skills');
      const dir = join(project, '.claude/skills');
      mkdirSync(shared, { recursive: true });
      mkdirSync(join(project, '.claude'));
      symlinkSync(shared, dir, 'junction');
      const env = { HOME: home };
      expect(
        runCli(['add', '../alpha', '-a', 'codex', 'claude-code', '-y'], project, env).exitCode
      ).toBe(0);
      symlinkSync(join(testDir, 'alpha'), join(shared, 'linked'), 'junction');
      writeProjectLock(['alpha', 'linked'], project);
      const before = readProjectSkills(project);
      const content = readFileSync(join(testDir, 'alpha/SKILL.md'), 'utf8');
      expect(existsSync(join(home, '.claude'))).toBe(false);
      expect(readFileSync(join(dir, 'alpha/SKILL.md'), 'utf8')).toBe(content);

      expect(
        runCli(['remove', 'alpha', 'linked', '-a', 'codex', '-y'], project, env).exitCode
      ).toBe(0);
      expect(readFileSync(join(dir, 'alpha/SKILL.md'), 'utf8')).toBe(content);
      expect(readFileSync(join(dir, 'linked/SKILL.md'), 'utf8')).toBe(content);
      expect(readProjectSkills(project)).toEqual(before);
    });

    describe.skipIf(process.platform === 'win32')('symlink followed by ..', () => {
      it.each([true, false])('keeps the shared entry only when used (used: %s)', (used) => {
        const other = join(testDir, 'other');
        const canonical = createTestSkill('alpha', 'Shared', join(project, '.agents/skills'));
        createTestSkill('alpha', 'Independent', join(other, '.agents/skills'));
        writeProjectLock(['alpha'], project);

        // The OS follows vendor before processing "..", crossing between projects.
        const child = join(used ? project : other, 'child');
        mkdirSync(child);
        symlinkSync(child, join(used ? other : project, 'vendor'));
        const dir = join(project, '.claude/skills');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, 'alpha/SKILL.md');
        const base = used ? '../../../other' : '../..';
        symlinkSync(`${base}/vendor/../.agents/skills/alpha`, join(dir, 'alpha'));
        const before = readFileSync(file, 'utf8');
        expect(before).toContain(used ? 'Shared' : 'Independent');

        expect(
          runCli(['remove', 'alpha', '-a', 'codex', '-y'], project, { HOME: home }).exitCode
        ).toBe(0);
        expect(existsSync(canonical)).toBe(used);
        expect(Object.hasOwn(readProjectSkills(project), 'alpha')).toBe(used);
        expect(readFileSync(file, 'utf8')).toBe(before);
      });
    });

    it.each(['directory', 'unrelated link', 'same external target'])(
      'cleans up the last use with Claude entry %s',
      (kind) => {
        const env = { HOME: home };
        expect(runCli(['add', '../alpha', '-a', 'codex', '-y'], project, env).exitCode).toBe(0);
        const canonical = join(project, '.agents/skills/alpha');
        expect(lstatSync(canonical).isDirectory()).toBe(true);
        expect(readProjectSkills(project).alpha).toBeDefined();

        const dir = join(project, '.claude/skills');
        const other = join(dir, 'alpha');
        if (kind === 'directory') {
          createTestSkill('alpha', 'Independent', dir);
        } else {
          if (kind === 'same external target') {
            renameSync(canonical, join(project, 'backup'));
            symlinkSync(join(testDir, 'alpha'), canonical, 'junction');
          }
          mkdirSync(dir, { recursive: true });
          symlinkSync(join(testDir, 'alpha'), other, 'junction');
        }
        const file = join(other, 'SKILL.md');
        const before = readFileSync(file, 'utf8');

        expect(runCli(['remove', 'alpha', '-a', 'codex', '-y'], project, env).exitCode).toBe(0);
        expect(lstatSync(canonical, { throwIfNoEntry: false })).toBeUndefined();
        expect(readProjectSkills(project).alpha).toBeUndefined();
        expect(lstatSync(other).isSymbolicLink()).toBe(kind !== 'directory');
        expect(readFileSync(file, 'utf8')).toBe(before);
      }
    );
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

    it.each([
      ['project', '~', ['Code Review']],
      ['global', '~', ['code-review', '-g']],
      ['global', 'another folder', ['code-review', '-g']],
    ])('keeps a %s skill whose folder the other lock shares, run from %s', (_scope, from, args) => {
      const testHome = join(testDir, 'home');
      const env = { HOME: testHome, USERPROFILE: testHome, XDG_STATE_HOME: '' };
      for (const [name, scope] of [
        ['Code Review', []],
        ['code-review', ['-g']],
      ] as const) {
        const source = createTestSkill(name, 'A skill', join(testHome, 'sources'));
        const add = runCli(
          ['add', source, '-a', 'claude-code', '--copy', '-y', ...scope],
          testHome,
          env
        );
        expect(add.exitCode).toBe(0);
      }
      const files = [
        '.claude/skills/code-review/SKILL.md',
        'skills-lock.json',
        '.agents/.skill-lock.json',
      ].map((file) => join(testHome, file));
      const before = files.map((file) => readFileSync(file, 'utf8'));

      const result = runCli(['remove', ...args, '-y'], from === '~' ? testHome : testDir, env);

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('SKILLS_INSTALL_NAME_COLLISION');
      expect(files.map((file) => readFileSync(file, 'utf8'))).toEqual(before);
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
      expect(result.stdout).toContain('Removed 2 skills');
      expect(result.stdout + result.stderr).toContain(
        'Skipped 2 untracked skill(s) not recorded in the lock file: mine, other-mine'
      );
      expect(existsSync(trackedDir)).toBe(false);
      expect(lstatSync(claudeLink, { throwIfNoEntry: false })).toBeUndefined();
      expect(existsSync(join(mineDir, 'SKILL.md'))).toBe(true);
      expect(existsSync(join(otherDir, 'SKILL.md'))).toBe(true);
      expect(Object.keys(readProjectSkills())).toEqual([]);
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
