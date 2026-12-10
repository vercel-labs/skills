/**
 * Tests for bounded depth-3 discovery inside skill container directories.
 *
 * Layouts like `skills/<category>/<skill>/SKILL.md` are common when a repo
 * groups skills by product or category. They should be discovered by
 * `discoverSkills()` and `findSkillMdPaths()` without users having to pass
 * `--full-depth`, while keeping the flat-layout, manifest, and
 * `examples/` / `tests/` behaviors intact.
 *
 * See: https://github.com/vercel-labs/skills/issues/747
 */

import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverSkills } from '../src/skills/discovery.ts';

function writeSkill(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} description\n---\n\n# ${name}\n`
  );
}

describe('discoverSkills — bounded depth-3 inside skill container dirs', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-nested-disk-${Date.now()}-${Math.random()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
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

  it('does not perform depth-2 descent from the repo root', async () => {
    // `examples/<x>/<skill>/SKILL.md` must stay invisible without --full-depth.
    writeSkill(join(testDir, 'examples', 'category', 'example-skill'), 'example-skill');
    writeSkill(join(testDir, 'skills', 'real-skill'), 'real-skill');

    const skills = await discoverSkills(testDir);

    expect(skills.map((s) => s.name)).toEqual(['real-skill']);
  });

  it('still requires --full-depth for skills deeper than three levels in a container', async () => {
    writeSkill(
      join(testDir, 'skills', 'level-1', 'level-2', 'level-3', 'deep-skill'),
      'deep-skill'
    );
    writeSkill(join(testDir, 'skills', 'shallow'), 'shallow-skill');

    const defaultSkills = await discoverSkills(testDir);
    expect(defaultSkills.map((s) => s.name).sort()).toEqual(['shallow-skill']);

    const fullSkills = await discoverSkills(testDir, undefined, { fullDepth: true });
    expect(fullSkills.map((s) => s.name).sort()).toEqual(['deep-skill', 'shallow-skill']);
  });
});
