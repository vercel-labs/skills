/**
 * Unit tests for filterSkills function in skills/discovery.ts
 *
 * These tests verify the skill matching logic. Multi-word skill names
 * must be quoted on the command line (e.g., --skill "Convex Best Practices").
 */

import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filterSkills, parseSkillMd } from '../src/skills/discovery.ts';
import type { Skill } from '../src/types.ts';

// Mock skill factory
function makeSkill(name: string, path: string = '/tmp/skill'): Skill {
  return { name, description: 'desc', path };
}

const skills: Skill[] = [
  makeSkill('convex-best-practices'),
  makeSkill('Convex Best Practices'),
  makeSkill('simple-skill'),
  makeSkill('foo'),
  makeSkill('bar'),
];

describe('filterSkills', () => {
  describe('quoted multi-word names', () => {
    it('matches quoted multi-word name case insensitive', () => {
      const result = filterSkills(skills, ['convex best practices']);
      expect(result.length).toBe(1);
      expect(result[0].name).toBe('Convex Best Practices');
    });
  });

  describe('no matches', () => {
    it('returns empty array for empty input', () => {
      const result = filterSkills(skills, []);
      expect(result.length).toBe(0);
    });
  });
});

describe('parseSkillMd warnings on parse failures', () => {
  let testDir: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-warn-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
    warnSpy.mockRestore();
  });

  it('warns when SKILL.md cannot be read', async () => {
    const skillPath = join(testDir, 'does-not-exist', 'SKILL.md');
    const result = await parseSkillMd(skillPath);
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('failed to read file'));
  });
});

describe('parseSkillMd with metadata', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-metadata-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  async function parseWithMetadata(metadata: string) {
    const skillPath = join(testDir, 'SKILL.md');
    writeFileSync(
      skillPath,
      `---
name: metadata-skill
description: A skill with metadata
metadata: ${metadata}
---

# Metadata Skill
`
    );
    return parseSkillMd(skillPath);
  }

  it.each([
    ['scalar', 'private'],
    ['array', '\n  - private\n  - generated'],
    ['null', 'null'],
  ])('omits %s metadata', async (_type, metadata) => {
    const result = await parseWithMetadata(metadata);

    expect(result).not.toBeNull();
    expect(result?.metadata).toBeUndefined();
  });
});
