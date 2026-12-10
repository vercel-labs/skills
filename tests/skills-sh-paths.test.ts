/**
 * Tests for the `paths` field of skills.sh.json, which lets a repo declare
 * extra skill container directories outside the hardcoded priority dirs.
 *
 * See: https://github.com/vercel-labs/skills/issues/2582
 */

import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverSkills } from '../src/skills/discovery.ts';
import { findSkillMdPaths, type RepoTree } from '../src/sources/blob.ts';

function skillMd(name: string): string {
  return `---\nname: ${name}\ndescription: ${name} description\n---\n\n# ${name}\n`;
}

function writeSkill(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillMd(name));
}

function writeConfig(dir: string, config: unknown): void {
  writeFileSync(
    join(dir, 'skills.sh.json'),
    typeof config === 'string' ? config : JSON.stringify(config)
  );
}

function makeTree(paths: string[]): RepoTree {
  return {
    sha: 'root-sha',
    branch: 'main',
    tree: paths.map((path) => ({
      path,
      type: path.includes('.') ? 'blob' : 'tree',
      sha: 'sha-' + path,
    })),
  };
}

describe('discoverSkills — skills.sh.json paths', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-sh-paths-${Date.now()}-${Math.random()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('walks declared paths with container depth', async () => {
    writeSkill(join(testDir, 'tools', 'skills', 'category', 'nested'), 'nested');
    writeSkill(join(testDir, 'skills', 'standard'), 'standard');
    writeConfig(testDir, { paths: ['./tools/skills'] });

    const skills = await discoverSkills(testDir);

    expect(skills.map((s) => s.name).sort()).toEqual(['nested', 'standard']);
  });
});

describe('findSkillMdPaths — extra containers', () => {
  it('only searches children of extra containers, matching discoverSkills', () => {
    const rootSkillTree = makeTree(['skills/standard/SKILL.md', 'tools/skills/SKILL.md']);
    expect(findSkillMdPaths(rootSkillTree, undefined, ['tools/skills'])).toEqual([
      'skills/standard/SKILL.md',
    ]);
  });
});
