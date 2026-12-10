import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { discoverSkills } from '../src/skills/discovery.ts';
import { getSkillFolderHashFromTree, type RepoTree } from '../src/sources/blob.ts';
import { checkAndPromptForDeletions } from '../src/commands/update/update.ts';

const unixOnly = it.skipIf(process.platform === 'win32');

let repoDir: string;

async function writeSkill(container: string, name: string): Promise<void> {
  const dir = join(repoDir, ...container.split('/'), name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: A skill used to verify container casing is preserved.\n---\n\nBody.\n`
  );
}

beforeEach(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'skills-casing-'));
});

afterEach(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

describe('discoverSkills container casing', () => {
  it('discovers skills under a capitalised Skills/ directory with real on-disk casing', async () => {
    await writeSkill('Skills', 'capitalised-container');
    // Include another priority container so the recursive fallback does not run on Linux.
    await writeSkill('.claude/skills', 'other-skill');

    const skills = await discoverSkills(repoDir);
    const skill = skills.find((s) => s.name === 'capitalised-container');

    expect(skill).toBeDefined();
    expect(skill!.path.endsWith(join('Skills', 'capitalised-container'))).toBe(true);
    expect(skill!.path).not.toContain(`${sep}skills${sep}`);
  });

  it('still finds skills under a lowercase skills/ directory', async () => {
    await writeSkill('skills', 'lowercase-container');

    const [skill] = await discoverSkills(repoDir);

    expect(skill!.name).toBe('lowercase-container');
    expect(skill!.path.endsWith(join('skills', 'lowercase-container'))).toBe(true);
  });

  it('resolves knownSkillDirs to real on-disk casing', async () => {
    await writeSkill('Skills', 'capitalised-container');

    const [skill] = await discoverSkills(repoDir, undefined, {
      fullDepth: true,
      knownSkillDirs: ['skills/capitalised-container'],
    });

    expect(skill!.name).toBe('capitalised-container');
    expect(skill!.path.endsWith(join('Skills', 'capitalised-container'))).toBe(true);
  });

  unixOnly('rejects a capitalised container symlink escaping the repository', async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), 'skills-casing-outside-'));
    try {
      const outsideSkill = join(outsideDir, 'escaped-skill');
      await mkdir(outsideSkill, { recursive: true });
      await writeFile(
        join(outsideSkill, 'SKILL.md'),
        `---\nname: escaped-skill\ndescription: Outside the repo.\n---\n`
      );
      await symlink(outsideDir, join(repoDir, 'Skills'));

      const skills = await discoverSkills(repoDir);
      expect(skills).toEqual([]);
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('getSkillFolderHashFromTree', () => {
  const tree: RepoTree = {
    sha: 'root-sha',
    branch: 'main',
    tree: [
      { path: 'Skills', type: 'tree', sha: 'container-sha' },
      { path: 'Skills/my-skill', type: 'tree', sha: 'skill-sha' },
      { path: 'Skills/my-skill/SKILL.md', type: 'blob', sha: 'blob-sha' },
    ],
  };

  it('resolves a path recorded with the wrong casing', () => {
    expect(getSkillFolderHashFromTree(tree, 'skills/my-skill/SKILL.md')).toBe('skill-sha');
  });

  it('resolves an exactly-cased path', () => {
    expect(getSkillFolderHashFromTree(tree, 'Skills/my-skill/SKILL.md')).toBe('skill-sha');
  });

  it('returns null when multiple case-colliding folders match', () => {
    const colliding: RepoTree = {
      sha: 'root-sha',
      branch: 'main',
      tree: [
        { path: 'Skills/my-skill', type: 'tree', sha: 'sha-1' },
        { path: 'SKILLS/my-skill', type: 'tree', sha: 'sha-2' },
      ],
    };

    expect(getSkillFolderHashFromTree(colliding, 'skills/my-skill/SKILL.md')).toBeNull();
  });

  it('returns null for a path that is genuinely absent', () => {
    expect(getSkillFolderHashFromTree(tree, 'Skills/gone/SKILL.md')).toBeNull();
  });
});

describe('checkAndPromptForDeletions', () => {
  const discovered = [
    { name: 'renamed-in-frontmatter', skillPath: 'Skills/my-skill/SKILL.md' },
    { name: 'my-skill', skillPath: 'plugins/my-skill/SKILL.md' },
  ];

  it('resolves a casing-only path mismatch instead of deleting or migrating to a mirror', async () => {
    const resolution = await checkAndPromptForDeletions(
      'owner/repo',
      ['my-skill'],
      { 'my-skill': { skillPath: 'skills/my-skill/SKILL.md' } },
      true,
      { yes: true },
      discovered
    );

    expect(resolution.deletedSkills).toEqual([]);
    expect(resolution.ambiguousSkills).toEqual([]);
    expect(resolution.resolvedPaths.get('my-skill')).toBe('Skills/my-skill/SKILL.md');
  });

  it('fails closed when multiple case-colliding paths match', async () => {
    const resolution = await checkAndPromptForDeletions(
      'owner/repo',
      ['my-skill'],
      { 'my-skill': { skillPath: 'skills/my-skill/SKILL.md' } },
      true,
      { yes: true },
      [
        { name: 'my-skill', skillPath: 'Skills/my-skill/SKILL.md' },
        { name: 'my-skill', skillPath: 'SKILLS/my-skill/SKILL.md' },
      ]
    );

    expect(resolution.deletedSkills).toEqual([]);
    expect(resolution.ambiguousSkills).toEqual(['my-skill']);
    expect(resolution.resolvedPaths.size).toBe(0);
  });

  it('still reports a skill that is absent upstream', async () => {
    const resolution = await checkAndPromptForDeletions(
      'owner/repo',
      ['gone'],
      { gone: { skillPath: 'Skills/gone/SKILL.md' } },
      true,
      { yes: true },
      discovered
    );

    expect(resolution.deletedSkills).toEqual(['gone']);
  });
});
