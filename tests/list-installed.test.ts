import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile, rm, symlink, realpath } from 'fs/promises';
import { join } from 'path';
import { tmpdir, platform } from 'os';
import { withWarnings } from '../src/diagnostics.ts';
import { createTestHomeEnvironment } from '../src/utils/test-utils.ts';

let listInstalledSkills: typeof import('../src/agents/installer.ts').listInstalledSkills;
let agentsModule: typeof import('../src/agents/definitions.ts');
let discoveryModule: typeof import('../src/skills/discovery.ts');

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
    discoveryModule = await import('../src/skills/discovery.ts');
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

  it('should return empty array for empty directory', async () => {
    const skills = await listInstalledSkills({ global: false, cwd: testDir });
    expect(skills).toEqual([]);
  });

  it('should find single skill in project directory', async () => {
    await createSkillDir(testDir, 'test-skill', {
      name: 'test-skill',
      description: 'A test skill',
    });

    const skills = await listInstalledSkills({ global: false, cwd: testDir });
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('test-skill');
    expect(skills[0]!.description).toBe('A test skill');
    expect(skills[0]!.scope).toBe('project');
  });

  it('should find multiple skills', async () => {
    await createSkillDir(testDir, 'skill-1', {
      name: 'skill-1',
      description: 'First skill',
    });
    await createSkillDir(testDir, 'skill-2', {
      name: 'skill-2',
      description: 'Second skill',
    });

    const skills = await listInstalledSkills({ global: false, cwd: testDir });
    expect(skills).toHaveLength(2);
    const skillNames = skills.map((s) => s.name).sort();
    expect(skillNames).toEqual(['skill-1', 'skill-2']);
  });

  it('should ignore directories without SKILL.md', async () => {
    await createSkillDir(testDir, 'valid-skill', {
      name: 'valid-skill',
      description: 'Valid skill',
    });

    // Create a directory without SKILL.md
    const invalidDir = join(testDir, '.agents', 'skills', 'invalid-skill');
    await mkdir(invalidDir, { recursive: true });
    await writeFile(join(invalidDir, 'other-file.txt'), 'content');

    const skills = await listInstalledSkills({ global: false, cwd: testDir });
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('valid-skill');
  });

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

  it('should filter by scope - project only', async () => {
    await createSkillDir(testDir, 'project-skill', {
      name: 'project-skill',
      description: 'Project skill',
    });

    const skills = await listInstalledSkills({ global: false, cwd: testDir });
    expect(skills).toHaveLength(1);
    expect(skills[0]!.scope).toBe('project');
  });

  it('should handle global scope option', async () => {
    vi.spyOn(agentsModule, 'detectInstalledAgents').mockResolvedValue([]);

    const skills = await listInstalledSkills({
      global: true,
      cwd: testDir,
    });

    expect(skills).toEqual([]);
  });

  it('attributes global canonical skills to universal agents with native global dirs', async () => {
    vi.spyOn(agentsModule, 'detectInstalledAgents').mockResolvedValue(['opencode']);

    const skillDir = join(testHome, '.agents', 'skills', 'opencode-global-attribution-test');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      `---
name: opencode-global-attribution-test
description: Test OpenCode global attribution
---

# opencode-global-attribution-test
`
    );

    try {
      const skills = await listInstalledSkills({
        global: true,
        agentFilter: ['opencode'],
      });

      const skill = skills.find((s) => s.name === 'opencode-global-attribution-test');
      expect(skill).toBeDefined();
      expect(skill!.agents).toContain('opencode');
    } finally {
      await rm(skillDir, { recursive: true, force: true });
    }
  });

  it('should apply agent filter', async () => {
    await createSkillDir(testDir, 'test-skill', {
      name: 'test-skill',
      description: 'Test skill',
    });

    // Filter by a specific agent (skill should still be returned)
    const skills = await listInstalledSkills({
      global: false,
      cwd: testDir,
      agentFilter: ['cursor'] as any,
    });
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('test-skill');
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
    await symlink(
      realSkillDir,
      join(agentSkillsDir, 'linked-skill'),
      platform() === 'win32' ? 'junction' : 'dir'
    );

    const skills = await listInstalledSkills({ global: false, cwd: testDir });
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('linked-skill');
  });

  it.skipIf(platform() === 'win32')(
    'should ignore dangling symlinks without a reachable SKILL.md',
    async () => {
      const agentSkillsDir = join(testDir, '.agents', 'skills');
      await mkdir(agentSkillsDir, { recursive: true });
      await symlink(join(testDir, 'does-not-exist'), join(agentSkillsDir, 'broken'), 'dir');

      const skills = await listInstalledSkills({ global: false, cwd: testDir });
      expect(skills).toEqual([]);
    }
  );

  it.skipIf(platform() === 'win32')(
    'should ignore symlinks that point to a regular file',
    async () => {
      const filePath = join(testDir, 'not-a-skill.md');
      await writeFile(filePath, '# not a skill');

      const agentSkillsDir = join(testDir, '.agents', 'skills');
      await mkdir(agentSkillsDir, { recursive: true });
      await symlink(filePath, join(agentSkillsDir, 'file-link'));

      const skills = await listInstalledSkills({ global: false, cwd: testDir });
      expect(skills).toEqual([]);
    }
  );

  it('does not repeatedly parse the same real SKILL.md reached through multiple agent links', async () => {
    const skillName = 'linked-canonical-skill';
    const canonicalSkillDir = await createSkillDir(testDir, skillName, {
      name: skillName,
      description: 'Skill shared through multiple agent links',
    });

    const linkType = platform() === 'win32' ? 'junction' : 'dir';
    const claudeSkillsDir = join(testDir, '.claude', 'skills');
    const windsurfSkillsDir = join(testDir, '.windsurf', 'skills');
    await mkdir(claudeSkillsDir, { recursive: true });
    await mkdir(windsurfSkillsDir, { recursive: true });
    await symlink(canonicalSkillDir, join(claudeSkillsDir, skillName), linkType);
    await symlink(canonicalSkillDir, join(windsurfSkillsDir, skillName), linkType);

    const realCanonicalSkillMdPath = await realpath(join(canonicalSkillDir, 'SKILL.md'));
    const parsedRealPaths: string[] = [];

    vi.spyOn(agentsModule, 'detectInstalledAgents').mockResolvedValue(['claude-code', 'windsurf']);
    const originalParseSkillMd = discoveryModule.parseSkillMd;
    vi.spyOn(discoveryModule, 'parseSkillMd').mockImplementation(async (skillMdPath, options) => {
      parsedRealPaths.push(await realpath(skillMdPath).catch(() => skillMdPath));
      return originalParseSkillMd(skillMdPath, options);
    });

    const skills = await listInstalledSkills({ global: false, cwd: testDir });

    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe(skillName);
    expect(skills[0]!.agents).toEqual(expect.arrayContaining(['claude-code', 'windsurf']));
    expect(parsedRealPaths.filter((p) => p === realCanonicalSkillMdPath)).toHaveLength(1);
  });

  it('deduplicates scans when agent skill directories link to the same physical directory', async () => {
    const skillDir = await createSkillDir(testDir, 'shared-dir-skill', {
      name: 'shared-dir-skill',
      description: 'Skill inside shared physical directory',
    });
    const canonicalSkillsDir = join(testDir, '.agents', 'skills');
    const linkType = platform() === 'win32' ? 'junction' : 'dir';

    await mkdir(join(testDir, '.claude'), { recursive: true });
    await mkdir(join(testDir, '.windsurf'), { recursive: true });
    await symlink(canonicalSkillsDir, join(testDir, '.claude', 'skills'), linkType);
    await symlink(canonicalSkillsDir, join(testDir, '.windsurf', 'skills'), linkType);

    const realSkillMdPath = await realpath(join(skillDir, 'SKILL.md'));
    const parsedRealPaths: string[] = [];

    vi.spyOn(agentsModule, 'detectInstalledAgents').mockResolvedValue(['claude-code', 'windsurf']);
    const originalParseSkillMd = discoveryModule.parseSkillMd;
    vi.spyOn(discoveryModule, 'parseSkillMd').mockImplementation(async (skillMdPath, options) => {
      parsedRealPaths.push(await realpath(skillMdPath).catch(() => skillMdPath));
      return originalParseSkillMd(skillMdPath, options);
    });

    const skills = await listInstalledSkills({ global: false, cwd: testDir });

    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('shared-dir-skill');
    expect(skills[0]!.agents).toEqual(expect.arrayContaining(['claude-code', 'windsurf']));
    expect(parsedRealPaths.filter((p) => p === realSkillMdPath)).toHaveLength(1);
  });

  it('indexes copied agent directories once and ignores non-skill entries without warnings', async () => {
    await createSkillDir(testDir, 'canonical-only-a', {
      name: 'canonical-only-a',
      description: 'Canonical skill A',
    });
    await createSkillDir(testDir, 'canonical-only-b', {
      name: 'canonical-only-b',
      description: 'Canonical skill B',
    });
    await createSkillDir(testDir, 'case-check', {
      name: 'case-check',
      description: 'Lowercase canonical skill',
    });

    const claudeSkillsDir = join(testDir, '.claude', 'skills');
    const copiedSkillDir = join(claudeSkillsDir, 'custom-dir-name');
    await mkdir(copiedSkillDir, { recursive: true });
    await writeFile(
      join(copiedSkillDir, 'SKILL.md'),
      '---\nname: canonical-only-a\ndescription: Copied under custom dir\n---\n'
    );

    // Subdirectory without SKILL.md (e.g. category folder) should not trigger warnings.
    await mkdir(join(claudeSkillsDir, 'empty-category'), { recursive: true });

    // Different-cased directory holding a different skill should not falsely match `case-check`.
    const differentCaseDir = join(claudeSkillsDir, 'Case-Check');
    await mkdir(differentCaseDir, { recursive: true });
    await writeFile(
      join(differentCaseDir, 'SKILL.md'),
      '---\nname: unrelated-other-skill\ndescription: Different skill\n---\n'
    );

    if (platform() !== 'win32') {
      // Dangling symlink in agent dir should be ignored without warnings.
      await symlink(join(testDir, 'missing-target'), join(claudeSkillsDir, 'broken-link'), 'dir');
    }

    const realCopiedSkillMd = await realpath(join(copiedSkillDir, 'SKILL.md'));
    const parsedRealPaths: string[] = [];
    const warnings: string[] = [];

    vi.spyOn(agentsModule, 'detectInstalledAgents').mockResolvedValue(['claude-code']);
    const originalParseSkillMd = discoveryModule.parseSkillMd;
    vi.spyOn(discoveryModule, 'parseSkillMd').mockImplementation(async (skillMdPath, options) => {
      parsedRealPaths.push(await realpath(skillMdPath).catch(() => skillMdPath));
      return originalParseSkillMd(skillMdPath, options);
    });

    const skills = await withWarnings(
      (warning) => warnings.push(warning.code),
      () => listInstalledSkills({ global: false, cwd: testDir })
    );

    expect(warnings).toEqual([]);
    expect(parsedRealPaths.filter((p) => p === realCopiedSkillMd)).toHaveLength(1);
    expect(skills.find((s) => s.name === 'canonical-only-a')?.agents).toEqual(['claude-code']);
    expect(skills.find((s) => s.name === 'canonical-only-b')?.agents).toEqual([]);
    expect(skills.find((s) => s.name === 'case-check')?.agents).toEqual([]);
  });

  // Issue #225 part 2: Skills in agent-specific directories should be found
  it('should find skills in agent-specific directories (issue #225)', async () => {
    vi.spyOn(agentsModule, 'detectInstalledAgents').mockResolvedValue(['cursor']);

    // Cursor now uses .agents/skills (universal directory)
    const cursorSkillDir = join(testDir, '.agents', 'skills', 'cursor-skill');
    await mkdir(cursorSkillDir, { recursive: true });
    await writeFile(
      join(cursorSkillDir, 'SKILL.md'),
      `---
name: cursor-skill
description: A skill in cursor directory
---

# cursor-skill
`
    );

    const skills = await listInstalledSkills({ global: false, cwd: testDir });

    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('cursor-skill');
    expect(skills[0]!.agents).toContain('cursor');
  });
});
