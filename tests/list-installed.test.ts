import { mkdir, mkdtemp, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestHomeEnvironment } from '../src/utils/test-utils.ts';

let listInstalledSkills: typeof import('../src/agents/installer.ts').listInstalledSkills;
let agentsModule: typeof import('../src/agents/definitions.ts');

describe('listInstalledSkills', () => {
  let testDir: string;
  let testHome: string;

  beforeAll(async () => {
    testHome = await mkdtemp(join(tmpdir(), 'skills-list-installed-home-'));

    for (const [name, value] of Object.entries(createTestHomeEnvironment(testHome))) {
      vi.stubEnv(name, value);
    }

    vi.resetModules();
    agentsModule = await import('../src/agents/definitions.ts');
    ({ listInstalledSkills } = await import('../src/agents/installer.ts'));
  });

  beforeEach(async () => {
    testDir = join(tmpdir(), `add-skill-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(testDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(testHome, { recursive: true, force: true });
  });

  // Helper to create a skill directory with SKILL.md
  async function createSkillDir(
    basePath: string,
    skillName: string,
    skillData: { name: string; description: string }
  ): Promise<string> {
    const skillDir = join(basePath, '.agents', 'skills', skillName);
    await mkdir(skillDir, { recursive: true });
    const skillMdContent = `---
name: ${skillData.name}
description: ${skillData.description}
---

# ${skillData.name}

${skillData.description}
`;
    await writeFile(join(skillDir, 'SKILL.md'), skillMdContent);
    return skillDir;
  }

  it('should handle invalid SKILL.md gracefully', async () => {
    await createSkillDir(testDir, 'valid-skill', {
      name: 'valid-skill',
      description: 'Valid skill',
    });

    // Create a directory with invalid SKILL.md (missing name/description)
    const invalidDir = join(testDir, '.agents', 'skills', 'invalid-skill');
    await mkdir(invalidDir, { recursive: true });
    await writeFile(join(invalidDir, 'SKILL.md'), '# Invalid\nNo frontmatter');

    const skills = await listInstalledSkills({ global: false, cwd: testDir });
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('valid-skill');
  });

  it.each([false, true])(
    'respects agent filters for undetected agent directories (global=%s)',
    async (global) => {
      vi.spyOn(agentsModule, 'detectInstalledAgents').mockResolvedValue([]);
      const created: string[] = [];
      try {
        for (const agentType of ['claude-code', 'augment'] as const) {
          const agent = agentsModule.agents[agentType];
          const base = global ? agent.globalSkillsDir! : join(testDir, agent.skillsDir);
          const dir = join(base, `${agentType}-filter-test`);
          await mkdir(dir, { recursive: true });
          created.push(dir);
          await writeFile(
            join(dir, 'SKILL.md'),
            `---\nname: ${agentType}-filter-test\ndescription: Agent filter regression\n---\n`
          );
        }
        const filtered = await listInstalledSkills({
          global,
          cwd: testDir,
          agentFilter: ['claude-code'],
        });
        expect(filtered.map((skill) => skill.name)).toEqual(['claude-code-filter-test']);
        expect(filtered[0]!.agents).toEqual(['claude-code']);
        const all = await listInstalledSkills({ global, cwd: testDir });
        expect(all.map((skill) => skill.name).sort()).toEqual([
          'augment-filter-test',
          'claude-code-filter-test',
        ]);
      } finally {
        for (const dir of created) await rm(dir, { recursive: true, force: true });
      }
    }
  );

  // Issue #225 part 1: Only installed agents should be attributed
  it('should only attribute skills to installed agents (issue #225)', async () => {
    // Mock: only Amp is installed (not Kimi, even though they share .agents/skills)
    vi.spyOn(agentsModule, 'detectInstalledAgents').mockResolvedValue(['amp']);

    await createSkillDir(testDir, 'test-skill', {
      name: 'test-skill',
      description: 'Test skill',
    });

    const skills = await listInstalledSkills({ global: false, cwd: testDir });

    expect(skills).toHaveLength(1);
    // Should only show amp, not kimi-code-cli
    expect(skills[0]!.agents).toContain('amp');
    expect(skills[0]!.agents).not.toContain('kimi-code-cli');
  });

  // Directory symlinks pointing at a real skill dir should be discovered.
  it('should find skill when the skill directory is a symlink', async () => {
    const realSkillDir = join(testDir, 'shared', 'linked-skill');
    await mkdir(realSkillDir, { recursive: true });
    await writeFile(
      join(realSkillDir, 'SKILL.md'),
      `---
name: linked-skill
description: Skill reached through a directory symlink
---

# linked-skill
`
    );

    const agentSkillsDir = join(testDir, '.agents', 'skills');
    await mkdir(agentSkillsDir, { recursive: true });
    await symlink(realSkillDir, join(agentSkillsDir, 'linked-skill'), 'dir');

    const skills = await listInstalledSkills({ global: false, cwd: testDir });
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('linked-skill');
  });
});
