/**
 * Tests for the --full-depth option in skill discovery.
 *
 * When a repository has both a root SKILL.md and nested skills in subdirectories,
 * the --full-depth flag allows discovering all skills instead of just the root one.
 */

import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverSkills } from '../src/skills/discovery.ts';

describe('discoverSkills with fullDepth option', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-full-depth-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('also checks the known skill dirs the walk does not reach', async () => {
    const deep = join(testDir, 'a', 'b', 'c', 'd', 'e', 'deep-skill');
    mkdirSync(deep, { recursive: true });
    writeFileSync(
      join(deep, 'SKILL.md'),
      `---
name: deep-skill
description: Six levels down
---
`
    );
    const outside = join(testDir, '..', `skills-full-depth-outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    writeFileSync(
      join(outside, 'SKILL.md'),
      `---
name: outside-skill
description: Not in the repo
---
`
    );

    try {
      const walked = await discoverSkills(testDir, undefined, { fullDepth: true });
      expect(walked).toHaveLength(0);

      const known = await discoverSkills(testDir, undefined, {
        fullDepth: true,
        knownSkillDirs: [
          'a/b/c/d/e/deep-skill',
          'a/b/c/d/e/deep-skill',
          'missing',
          '../' + outside.split('/').pop(),
        ],
      });
      expect(known.map((skill) => skill.name)).toEqual(['deep-skill']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
