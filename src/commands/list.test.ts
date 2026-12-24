import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeSkillFolderHash } from '../skills/hash.ts';
import { runCli } from '../utils/test-utils.ts';

describe('list command', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-list-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  function createTestSkill(
    root: string,
    name: string,
    description: string,
    dir = '.agents'
  ): string {
    const skillDir = join(root, dir, 'skills', name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: ${name}
description: ${description}
---
# ${name}
`
    );
    return skillDir;
  }

  describe('CLI integration', () => {
    it('should show message when no project skills found', () => {
      const result = runCli(['list'], testDir);
      expect(result.stdout).toContain('No project skills found');
      expect(result.stdout).toContain('Try listing global skills with -g');
      expect(result.exitCode).toBe(0);
    });

    describe('lock status', () => {
      beforeEach(async () => {
        createTestSkill(testDir, 'tracked-skill', 'Installed and locked');
        createTestSkill(testDir, 'handmade-skill', 'Installed, not locked');
        createTestSkill(testDir, 'edited-skill', 'Installed, changed since locked');
        const entry = { source: 'owner/repo', sourceType: 'github', computedHash: 'h' };
        const trackedHash = await computeSkillFolderHash(
          join(testDir, '.agents', 'skills', 'tracked-skill')
        );
        writeFileSync(
          join(testDir, 'skills-lock.json'),
          JSON.stringify({
            version: 2,
            skills: {
              'tracked-skill': { ...entry, computedHash: trackedHash },
              'edited-skill': entry,
              'gone-skill': entry,
            },
          })
        );
      });

      it('lists reusable agent IDs alongside display names in JSON', () => {
        createTestSkill(testDir, 'demo', 'Demo skill', '.claude');
        const env = { HOME: join(testDir, 'home') };
        const rows = JSON.parse(runCli(['list', '--json'], testDir, env).stdout);
        expect(rows).toContainEqual(
          expect.objectContaining({
            name: 'handmade-skill',
            agents: [],
            agentIds: [],
          })
        );
        expect(rows).toContainEqual(
          expect.objectContaining({
            name: 'gone-skill',
            status: 'missing',
            agents: [],
            agentIds: [],
          })
        );
        const demo = rows.find((row: { name: string }) => row.name === 'demo');
        expect(demo).toMatchObject({ agents: ['Claude Code'], agentIds: ['claude-code'] });
      });

      it('labels untracked skills and lists missing ones', () => {
        const { stdout } = runCli(['list'], testDir);

        expect(stdout).toContain('Source: untracked');
        expect(stdout).toMatch(/edited-skill[\s\S]*modified/);
        expect(stdout).toContain('Missing');
        expect(stdout).toContain('gone-skill');
      });
    });

    it('should group skills whose plugin name is an Object prototype key', () => {
      const testHome = join(testDir, 'home');
      createTestSkill(testHome, 'beta', 'A skill from a reserved plugin name');
      const lockDir = join(testHome, '.local', 'state', 'skills');
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(
        join(lockDir, '.skill-lock.json'),
        JSON.stringify({
          version: 3,
          skills: {
            beta: {
              source: 'owner/repo',
              sourceUrl: 'https://github.com/owner/repo',
              sourceType: 'github',
              skillFolderHash: 'hash',
              pluginName: 'constructor',
              installedAt: '2026-07-01T00:00:00.000Z',
              updatedAt: '2026-07-01T00:00:00.000Z',
            },
          },
        })
      );

      const result = runCli(['list', '-g'], testDir, { HOME: testHome });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Constructor');
      expect(result.stdout).toContain('beta');
    });

    it('lists every detected agent sharing a skill directory', () => {
      const testHome = join(testDir, 'home');
      mkdirSync(join(testHome, '.trae'), { recursive: true });
      mkdirSync(join(testHome, '.trae-cn'), { recursive: true });
      const skillDir = join(testDir, '.trae', 'skills', 'shared-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: shared-skill\ndescription: Shared skill\n---\n'
      );

      for (const filter of [[], ['-a', 'trae', 'trae-cn']]) {
        const result = runCli(['list', '--json', ...filter], testDir, { HOME: testHome });
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject([
          { name: 'shared-skill', agents: ['Trae', 'Trae CN'] },
        ]);
      }
    });

    it('should show error for invalid agent filter', () => {
      const result = runCli(['list', '-a', 'invalid-agent'], testDir);
      expect(result.stdout).toContain('Invalid agents');
      expect(result.stdout).toContain('invalid-agent');
      expect(result.exitCode).toBe(1);
    });
  });

  describe('help output', () => {
    it('should include list examples in help', () => {
      const result = runCli(['--help']);
      expect(result.stdout).toContain('skills list');
      expect(result.stdout).toContain('skills ls -g');
      expect(result.stdout).toContain('skills ls -a claude-code');
    });
  });
});
