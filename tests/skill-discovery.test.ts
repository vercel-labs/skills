import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installSkillForAgent, setInstalledSkillName } from '../src/agents/installer.ts';
import { getSkillRepoPaths, sourceSkillHash } from '../src/commands/add/pipeline.ts';
import { withWarnings } from '../src/diagnostics.ts';
import { getLockedSkillState } from '../src/lock/local.ts';
import { discoverSkills, discoverSkillsAtPaths, isSubpathSafe } from '../src/skills/discovery.ts';
import { findSkillMdPaths, type RepoTree } from '../src/sources/blob.ts';

function writeSkill(dir: string, name: string, filename = 'SKILL.md'): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, filename),
    `---\nname: ${name}\ndescription: ${name} description\n---\n\n# ${name}\n`
  );
}

function makeTree(paths: string[]): RepoTree {
  return {
    sha: 'root-sha',
    branch: 'main',
    tree: paths.map((path) => ({
      path,
      type: path.includes('.') ? 'blob' : 'tree',
      sha: 'sha-' + path.replace(/[^a-z0-9]/gi, '_'),
    })),
  };
}

describe('skill discovery', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'skills-discovery-'));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('rejects subpaths that escape basePath', () => {
    expect(isSubpathSafe('/tmp/repo', '..')).toBe(false);
    expect(isSubpathSafe('/tmp/repo', '../etc')).toBe(false);
    expect(isSubpathSafe('/tmp/repo', '../../etc/passwd')).toBe(false);
    expect(isSubpathSafe('/tmp/repo', 'skills/../../..')).toBe(false);
  });

  it('counts fallback depth from the selected subpath on disk and in GitHub trees', async () => {
    const root = 'packages/app';
    const dirs = ['custom/near', 'custom/a/b/c/limit', 'custom/a/b/c/d/deep'];
    for (const dir of dirs) writeSkill(join(testDir, root, dir), dir.split('/').at(-1)!);

    const skills = await discoverSkills(testDir, root);
    expect(skills.map((skill) => skill.name).sort()).toEqual(['limit', 'near']);

    const paths = dirs.map((dir) => `${root}/${dir}/SKILL.md`);
    expect(findSkillMdPaths(makeTree(paths), root)).toEqual(paths.slice(0, 2));
  });

  it('finds mixed-case containers alongside direct skills without changing repository paths', async () => {
    const paths = ['alpha/SKILL.md', 'Skills/beta/SKILL.md', '.Claude/Skills/gamma/Skill.md'];
    writeSkill(join(testDir, 'alpha'), 'alpha');
    writeSkill(join(testDir, 'Skills', 'beta'), 'beta');
    writeSkill(join(testDir, '.Claude', 'Skills', 'gamma'), 'gamma', 'Skill.md');

    const skills = await discoverSkills(testDir);
    expect(skills.map((skill) => skill.name).sort()).toEqual(['alpha', 'beta', 'gamma']);
    const tree = makeTree(paths);
    for (const path of ['Skills', '.Claude', '.Claude/Skills']) {
      tree.tree.push({ path, type: 'tree', sha: path });
    }
    expect(findSkillMdPaths(tree)).toEqual(paths);
  });

  it('prefers an exact container under the selected subpath over its case variants', () => {
    const tree = makeTree([
      'pkg/Skills',
      'pkg/Skills/other/SKILL.md',
      'pkg/skills',
      'pkg/skills/chosen/SKILL.md',
    ]);
    expect(findSkillMdPaths(tree, 'pkg')).toEqual(['pkg/skills/chosen/SKILL.md']);
  });

  it('walks catalog subpaths and skills.sh.json extra containers consistently', async () => {
    // Tree catalog layouts
    const tree = makeTree([
      'skills/aaa-probe/SKILL.md',
      'skills/build/check/SKILL.md',
      'skills/frontend/react/hooks/SKILL.md',
      'skills/level-1/level-2/level-3/deep/SKILL.md',
      'other/category/out-of-scope/SKILL.md',
    ]);
    expect(findSkillMdPaths(tree, 'skills').sort()).toEqual([
      'skills/aaa-probe/SKILL.md',
      'skills/build/check/SKILL.md',
      'skills/frontend/react/hooks/SKILL.md',
    ]);

    const nestedTree = makeTree([
      'packages/app/skills/build/check/SKILL.md',
      'packages/app/skills/frontend/react/hooks/SKILL.md',
    ]);
    expect(findSkillMdPaths(nestedTree, 'packages/app/skills').sort()).toEqual([
      'packages/app/skills/build/check/SKILL.md',
      'packages/app/skills/frontend/react/hooks/SKILL.md',
    ]);

    // Extra containers only search children
    const rootSkillTree = makeTree(['skills/standard/SKILL.md', 'tools/skills/SKILL.md']);
    expect(findSkillMdPaths(rootSkillTree, undefined, ['tools/skills'])).toEqual([
      'skills/standard/SKILL.md',
    ]);

    // On-disk skills.sh.json paths with container depth
    writeSkill(join(testDir, 'tools', 'skills', 'category', 'nested'), 'nested');
    writeSkill(join(testDir, 'skills', 'standard'), 'standard');
    writeFileSync(join(testDir, 'skills.sh.json'), JSON.stringify({ paths: ['./tools/skills'] }));
    const skills = await discoverSkills(testDir);
    expect(skills.map((s) => s.name).sort()).toEqual(['nested', 'standard']);
  });

  it('checks knownSkillDirs under fullDepth while ignoring traversal outside the repo', async () => {
    const deep = join(testDir, 'a', 'b', 'c', 'd', 'e', 'deep-skill');
    writeSkill(deep, 'deep-skill');
    const outside = mkdtempSync(join(tmpdir(), 'skills-full-depth-outside-'));

    try {
      writeSkill(outside, 'outside-skill');

      const walked = await discoverSkills(testDir, undefined, { fullDepth: true });
      expect(walked).toHaveLength(0);

      const known = await discoverSkills(testDir, undefined, {
        fullDepth: true,
        knownSkillDirs: [
          'a/b/c/d/e/deep-skill',
          'a/b/c/d/e/deep-skill',
          'missing',
          '../' + outside.split(/[\\/]/).pop(),
        ],
      });
      expect(known.map((skill) => skill.name)).toEqual(['deep-skill']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.each(['.agents/skills', '.augment/skills', 'agent/skills'])(
    'ignores project-installed skills in %s tracked by skills-lock.json',
    async (agentDir) => {
      writeSkill(join(testDir, agentDir, 'installed-skill'), 'installed-skill');
      writeSkill(join(testDir, 'skills', 'source-skill'), 'source-skill');
      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: {
            'installed-skill': {
              source: 'owner/repo',
              sourceType: 'github',
              skillPath: 'skills/installed-skill/SKILL.md',
              computedHash: 'hash',
            },
          },
        })
      );

      const skills = await discoverSkills(testDir);
      expect(skills.map((s) => s.name)).toEqual(['source-skill']);
    }
  );

  it('skips dependencies and build output during fallback discovery', async () => {
    const dirs = ['custom/source', 'node_modules/pkg', 'app/dist/copy', 'build/custom/generated'];
    for (const dir of dirs) writeSkill(join(testDir, dir), dir.split('/').at(-1)!);

    const skills = await discoverSkills(testDir);
    expect(skills.map((skill) => skill.name)).toEqual(['source']);

    const tree = makeTree(dirs.map((dir) => `${dir}/SKILL.md`));
    expect(findSkillMdPaths(tree)).toEqual(['custom/source/SKILL.md']);
    expect(findSkillMdPaths(tree, 'build')).toEqual(['build/custom/generated/SKILL.md']);
  });

  it('bounds default discovery depth (skips examples/ and >3 nested container levels without --full-depth)', async () => {
    writeSkill(join(testDir, 'examples', 'category', 'example-skill'), 'example-skill');
    writeSkill(
      join(testDir, 'skills', 'level-1', 'level-2', 'level-3', 'deep-skill'),
      'deep-skill'
    );
    writeSkill(join(testDir, 'skills', 'shallow'), 'shallow-skill');

    const defaultSkills = await discoverSkills(testDir);
    expect(defaultSkills.map((s) => s.name)).toEqual(['shallow-skill']);

    const fullSkills = await discoverSkills(testDir, undefined, { fullDepth: true });
    expect(fullSkills.map((s) => s.name).sort()).toEqual([
      'deep-skill',
      'example-skill',
      'shallow-skill',
    ]);
  });

  it('only hides nested skills under the exact ancestor directory in a Git tree', () => {
    const tree = makeTree([
      'skills/Build/Skill.md',
      'skills/Build/example/SKILL.md',
      'skills/build/check/SKILL.md',
    ]);
    expect(findSkillMdPaths(tree)).toEqual([
      'skills/Build/Skill.md',
      'skills/build/check/SKILL.md',
    ]);
  });

  it('preserves lowercase skill.md paths and tracks renamed lock hashes (#1220)', async () => {
    const rootRepo = join(testDir, 'root-repo');
    writeSkill(rootRepo, 'logs-support', 'skill.md');

    const discovered = await discoverSkills(rootRepo);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.skillMdFile).toBe('skill.md');
    expect(
      getSkillRepoPaths({ skills: discovered, tempDir: rootRepo, blobResult: null }, discovered)[
        'logs-support'
      ]
    ).toBe('skill.md');

    const repo = join(testDir, 'repo');
    const project = join(testDir, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeSkill(join(repo, 'logs-support'), 'logs-support', 'skill.md');

    const [subDiscovered] = await discoverSkills(repo);
    const renamed = { ...subDiscovered!, name: 'renamed-logs', renamedFrom: 'logs-support' };
    const result = await installSkillForAgent(renamed, 'claude-code', {
      global: false,
      cwd: project,
      mode: 'copy',
    });
    expect(result.success).toBe(true);
    await setInstalledSkillName(result.canonicalPath ?? result.path, renamed.name);

    const computedHash = await sourceSkillHash(renamed);
    const state = await getLockedSkillState(
      renamed.name,
      { computedHash },
      project,
      result.canonicalPath ?? result.path
    );
    expect(state).toBe('tracked');
  });

  it('discoverSkillsAtPaths reads only requested paths, skips warnings elsewhere, and blocks traversal/symlinks', async () => {
    const repo = join(testDir, 'repo');
    const outside = join(testDir, 'outside');
    writeSkill(join(repo, 'skills', 'alpha'), 'alpha');
    writeSkill(outside, 'secret');

    // Unrelated broken SKILL.md that a full walk would warn about
    mkdirSync(join(repo, 'skills', 'broken'), { recursive: true });
    writeFileSync(
      join(repo, 'skills', 'broken', 'SKILL.md'),
      '---\nname: broken\ndescription: Pass: everything\n---\n'
    );
    // Symlink escaping the repository root
    mkdirSync(join(repo, 'skills', 'escape'), { recursive: true });
    symlinkSync(join(outside, 'SKILL.md'), join(repo, 'skills', 'escape', 'SKILL.md'));
    // Non-SKILL.md file
    writeFileSync(join(repo, 'README.md'), '---\nname: fake\ndescription: fake\n---\n');
    // Source-installed project skill tracked in repo's own skills-lock.json
    writeSkill(join(repo, '.agents', 'skills', 'installed-dep'), 'installed-dep');
    writeFileSync(
      join(repo, 'skills-lock.json'),
      JSON.stringify({
        version: 2,
        skills: {
          'installed-dep': { source: 'other/repo', sourceType: 'github', computedHash: 'x' },
        },
      })
    );

    const warnings: string[] = [];
    const result = await withWarnings(
      (d) => warnings.push(d.message),
      () =>
        discoverSkillsAtPaths(repo, [
          'skills/alpha/SKILL.md',
          'skills\\alpha\\SKILL.md',
          'skills/missing/SKILL.md',
          '../outside/SKILL.md',
          'skills/escape/SKILL.md',
          'README.md',
          '.agents/skills/installed-dep/SKILL.md',
        ])
    );

    expect(warnings).toEqual([]);
    expect(result.skills.map((s) => s.name)).toEqual(['alpha']);
    expect(result.missingPaths).toEqual([
      'skills/missing/SKILL.md',
      '../outside/SKILL.md',
      'skills/escape/SKILL.md',
      'README.md',
      '.agents/skills/installed-dep/SKILL.md',
    ]);
  });

  const unixOnly = it.skipIf(process.platform === 'win32');

  unixOnly(
    'ignores an external SKILL.md symlink above a nested skill whether its target exists or is missing',
    async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), 'skills-nested-outside-'));
      const existingTarget = join(outsideDir, 'SKILL.md');
      const missingTarget = join(outsideDir, 'missing.md');
      writeFileSync(
        existingTarget,
        '---\nname: outside-skill\ndescription: outside description\n---\n'
      );

      try {
        for (const [label, target] of [
          ['existing', existingTarget],
          ['missing', missingTarget],
        ] as const) {
          const repoDir = join(testDir, `repo-${label}`);
          writeSkill(join(repoDir, 'skills', 'category', 'nested'), 'nested-skill');
          symlinkSync(target, join(repoDir, 'skills', 'category', 'SKILL.md'));

          const defaultSkills = await discoverSkills(repoDir);
          const skipFullSkills = await discoverSkills(repoDir, undefined, { skipFullSearch: true });
          const fullDepthSkills = await discoverSkills(repoDir, undefined, { fullDepth: true });

          expect(defaultSkills.map((s) => s.name)).toEqual(['nested-skill']);
          expect(skipFullSkills.map((s) => s.name)).toEqual(['nested-skill']);
          expect(fullDepthSkills.map((s) => s.name)).toEqual(['nested-skill']);
        }
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    }
  );

  unixOnly(
    'ignores an external root SKILL.md symlink and still discovers nested skills',
    async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), 'skills-root-outside-'));
      const existingTarget = join(outsideDir, 'SKILL.md');
      const missingTarget = join(outsideDir, 'missing.md');
      writeFileSync(
        existingTarget,
        '---\nname: outside-root\ndescription: outside root description\n---\n'
      );

      try {
        for (const [label, target] of [
          ['existing', existingTarget],
          ['missing', missingTarget],
        ] as const) {
          const repoDir = join(testDir, `root-repo-${label}`);
          writeSkill(join(repoDir, 'skills', 'nested'), 'nested-skill');
          symlinkSync(target, join(repoDir, 'SKILL.md'));

          const skills = await discoverSkills(repoDir);
          expect(skills.map((s) => s.name)).toEqual(['nested-skill']);
        }
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    }
  );

  unixOnly('still stops descending past an internal SKILL.md symlink', async () => {
    writeSkill(join(testDir, 'shared'), 'shared-skill');
    writeSkill(join(testDir, 'skills', 'category', 'nested'), 'nested-skill');
    symlinkSync('../../shared/SKILL.md', join(testDir, 'skills', 'category', 'SKILL.md'));

    const skills = await discoverSkills(testDir);

    expect(skills.map((s) => s.name)).toEqual(['shared-skill']);
  });
});
