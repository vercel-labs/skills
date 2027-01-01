/**
 * Tests for discovering skills declared in plugin manifests.
 */
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverSkills } from '../src/skills/discovery.ts';
import { getPluginGroupings } from '../src/skills/plugin-manifest.ts';

describe('discoverSkills with plugin manifests', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-manifest-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should handle missing manifest gracefully', async () => {
    // No .claude-plugin directory
    const skills = await discoverSkills(testDir);
    expect(skills).toHaveLength(0);
  });

  it('should handle invalid JSON gracefully', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    writeFileSync(join(testDir, '.claude-plugin/marketplace.json'), 'not valid json');

    const skills = await discoverSkills(testDir);
    expect(skills).toHaveLength(0);
  });

  it('should discover both explicit and conventional skills from same plugin', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    writeFileSync(
      join(testDir, '.claude-plugin/marketplace.json'),
      JSON.stringify({
        plugins: [
          {
            name: 'mixed-plugin',
            source: './mixed',
            skills: ['./custom-skills/explicit-skill'], // Explicit path
          },
        ],
      })
    );

    // Explicit skill in custom location
    mkdirSync(join(testDir, 'mixed/custom-skills/explicit-skill'), { recursive: true });
    writeFileSync(
      join(testDir, 'mixed/custom-skills/explicit-skill/SKILL.md'),
      `---
name: explicit-skill
description: Explicitly declared
---
`
    );

    // Conventional skill in skills/
    mkdirSync(join(testDir, 'mixed/skills/conventional-skill'), { recursive: true });
    writeFileSync(
      join(testDir, 'mixed/skills/conventional-skill/SKILL.md'),
      `---
name: conventional-skill
description: Found via convention
---
`
    );

    const skills = await discoverSkills(testDir);
    expect(skills).toHaveLength(2);
    const names = skills.map((s) => s.name).sort();
    expect(names).toEqual(['conventional-skill', 'explicit-skill']);
  });

  it('should resolve a bare plugin name under pluginRoot', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    writeFileSync(
      join(testDir, '.claude-plugin/marketplace.json'),
      JSON.stringify({
        metadata: { pluginRoot: './plugins' },
        plugins: [{ name: 'my-plugin', source: 'my-plugin', skills: ['./skills/review'] }],
      })
    );

    // A standard skill prevents recursive fallback from masking a skipped plugin.
    for (const dir of ['skills/base', 'plugins/my-plugin/skills/review']) {
      mkdirSync(join(testDir, dir), { recursive: true });
      writeFileSync(
        join(testDir, dir, 'SKILL.md'),
        `---\nname: ${dir.split('/').pop()}\ndescription: Test\n---\n`
      );
    }

    const skills = await discoverSkills(testDir);
    expect(skills.find((skill) => skill.name === 'review')?.pluginNames).toEqual(['my-plugin']);
  });

  it('should reject paths without ./ prefix (per Claude Code convention)', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });

    // Paths without './' prefix should be rejected
    // Use a non-standard directory that WON'T be found by fallback search
    writeFileSync(
      join(testDir, '.claude-plugin/marketplace.json'),
      JSON.stringify({
        metadata: { pluginRoot: 'custom-plugins' }, // Missing './' prefix - INVALID
        plugins: [{ source: './my-plugin', skills: ['./custom-skills/my-skill'] }],
      })
    );

    // Create the plugin in a non-standard location only reachable via manifest
    mkdirSync(join(testDir, 'custom-plugins/my-plugin/custom-skills/my-skill'), {
      recursive: true,
    });
    writeFileSync(
      join(testDir, 'custom-plugins/my-plugin/custom-skills/my-skill/SKILL.md'),
      `---
name: unreachable-skill
description: Should not be found - pluginRoot lacks ./
---
`
    );

    // Also create a skill in standard location to prevent fallback deep search
    mkdirSync(join(testDir, 'skills/standard-skill'), { recursive: true });
    writeFileSync(
      join(testDir, 'skills/standard-skill/SKILL.md'),
      `---
name: standard-skill
description: Found via standard location
---
`
    );

    const skills = await discoverSkills(testDir);
    // Only the standard skill should be found, not the one behind invalid pluginRoot
    expect(skills).toHaveLength(1);
    expect(skills[0].name).toBe('standard-skill');
  });

  it('should reject skill paths without ./ prefix', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });

    // Use SEPARATE non-standard directories to isolate the test
    // (parent dir scanning would find siblings if in same parent)
    writeFileSync(
      join(testDir, '.claude-plugin/plugin.json'),
      JSON.stringify({
        skills: ['invalid-loc/bare-skill', './valid-loc/valid-skill'], // First lacks ./
      })
    );

    // Skill with invalid path (no ./) - in its own directory tree
    mkdirSync(join(testDir, 'invalid-loc/bare-skill'), { recursive: true });
    writeFileSync(
      join(testDir, 'invalid-loc/bare-skill/SKILL.md'),
      `---
name: bare-skill
description: Should not be found - path lacks ./
---
`
    );

    // Skill with valid path - in separate directory tree
    mkdirSync(join(testDir, 'valid-loc/valid-skill'), { recursive: true });
    writeFileSync(
      join(testDir, 'valid-loc/valid-skill/SKILL.md'),
      `---
name: valid-skill
description: Should be found - path has ./
---
`
    );

    // Add a skill in standard location to prevent fallback search
    mkdirSync(join(testDir, 'skills/standard'), { recursive: true });
    writeFileSync(
      join(testDir, 'skills/standard/SKILL.md'),
      `---
name: standard-skill
description: Standard location
---
`
    );

    const skills = await discoverSkills(testDir);
    const names = skills.map((s) => s.name).sort();
    // Should find: valid-skill (via valid manifest path) and standard-skill (via convention)
    // Should NOT find: bare-skill (manifest path lacks ./)
    expect(names).toEqual(['standard-skill', 'valid-skill']);
  });

  it('should discover skills from nested manifest directories', async () => {
    // Each skills entry is a directory containing <name>/SKILL.md.
    // When one entry is a subdirectory of another, both must be scanned.
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    writeFileSync(
      join(testDir, '.claude-plugin/plugin.json'),
      JSON.stringify({
        name: 'nested-plugin',
        skills: ['./skills/group-a/', './skills/group-a/subgroup/'],
      })
    );

    mkdirSync(join(testDir, 'skills/group-a/skill-1'), { recursive: true });
    writeFileSync(
      join(testDir, 'skills/group-a/skill-1/SKILL.md'),
      '---\nname: skill-1\ndescription: Test\n---\n'
    );
    mkdirSync(join(testDir, 'skills/group-a/subgroup/skill-2'), { recursive: true });
    writeFileSync(
      join(testDir, 'skills/group-a/subgroup/skill-2/SKILL.md'),
      '---\nname: skill-2\ndescription: Test\n---\n'
    );

    const skills = await discoverSkills(testDir);
    const names = skills.map((s) => s.name).sort();
    expect(names).toEqual(['skill-1', 'skill-2']);
  });

  it('should discover skills from nested non-standard manifest directories', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    writeFileSync(
      join(testDir, '.claude-plugin/plugin.json'),
      JSON.stringify({
        name: 'custom-nested-plugin',
        skills: ['./custom-skills/group-a/', './custom-skills/group-a/subgroup/'],
      })
    );

    mkdirSync(join(testDir, 'custom-skills/group-a/skill-1'), { recursive: true });
    writeFileSync(
      join(testDir, 'custom-skills/group-a/skill-1/SKILL.md'),
      '---\nname: skill-1\ndescription: Test\n---\n'
    );
    mkdirSync(join(testDir, 'custom-skills/group-a/subgroup/skill-2'), { recursive: true });
    writeFileSync(
      join(testDir, 'custom-skills/group-a/subgroup/skill-2/SKILL.md'),
      '---\nname: skill-2\ndescription: Test\n---\n'
    );
    // Conventional skill prevents recursive fallback from masking manifest discovery
    mkdirSync(join(testDir, 'skills/standard'), { recursive: true });
    writeFileSync(
      join(testDir, 'skills/standard/SKILL.md'),
      '---\nname: standard-skill\ndescription: Standard location\n---\n'
    );

    const skills = await discoverSkills(testDir);
    const names = skills.map((s) => s.name).sort();
    expect(names).toEqual(['skill-1', 'skill-2', 'standard-skill']);
  });

  it('should discover and group a skill declared as a single path string', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    writeFileSync(
      join(testDir, '.claude-plugin/plugin.json'),
      JSON.stringify({ name: 'string-plugin', skills: './custom-skills/declared-skill' })
    );

    mkdirSync(join(testDir, 'custom-skills/declared-skill'), { recursive: true });
    writeFileSync(
      join(testDir, 'custom-skills/declared-skill/SKILL.md'),
      '---\nname: declared-skill\ndescription: Declared as a string\n---\n'
    );
    // Conventional skill prevents recursive fallback from masking manifest discovery
    mkdirSync(join(testDir, 'skills/standard'), { recursive: true });
    writeFileSync(
      join(testDir, 'skills/standard/SKILL.md'),
      '---\nname: standard-skill\ndescription: Standard location\n---\n'
    );

    const skills = await discoverSkills(testDir);
    const byName = new Map(skills.map((s) => [s.name, s.pluginNames]));
    expect([...byName.keys()].sort()).toEqual(['declared-skill', 'standard-skill']);
    expect(byName.get('declared-skill')).toEqual(['string-plugin']);
  });

  it('should not discover undeclared siblings when manifest declares a direct skill path', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    writeFileSync(
      join(testDir, '.claude-plugin/plugin.json'),
      JSON.stringify({
        name: 'direct-plugin',
        skills: ['./custom-skills/declared-skill'],
      })
    );

    mkdirSync(join(testDir, 'custom-skills/declared-skill'), { recursive: true });
    writeFileSync(
      join(testDir, 'custom-skills/declared-skill/SKILL.md'),
      '---\nname: declared-skill\ndescription: Declared directly\n---\n'
    );
    mkdirSync(join(testDir, 'custom-skills/undeclared-sibling'), { recursive: true });
    writeFileSync(
      join(testDir, 'custom-skills/undeclared-sibling/SKILL.md'),
      '---\nname: undeclared-sibling\ndescription: Should not be discovered\n---\n'
    );

    const skills = await discoverSkills(testDir);
    expect(skills.map((s) => s.name)).toEqual(['declared-skill']);
  });

  it('strips terminal escapes from manifest plugin names in linear time', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    mkdirSync(join(testDir, 'skills', 'x'), { recursive: true });
    mkdirSync(join(testDir, 'skills', 'y'), { recursive: true });
    mkdirSync(join(testDir, 'skills', 'z'), { recursive: true });
    writeFileSync(
      join(testDir, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({
        plugins: [
          { name: 'evil\x1b[2Jplugin', source: './', skills: ['./skills/x'] },
          { name: '\x1b[2J   ', source: './', skills: ['./skills/y'] },
          {
            name: 'long-' + '\x1b]\x1bP\x1b^\x1b_'.repeat(12_500) + '-plugin',
            source: './',
            skills: ['./skills/z'],
          },
          {
            name: '\x1b]'.repeat(25_000) + 'unused',
            source: './',
            skills: [],
          },
        ],
      })
    );

    const start = performance.now();
    const groupings = await getPluginGroupings(testDir);
    const elapsedMs = performance.now() - start;

    const pluginNames = groupings.get(resolve(testDir, 'skills/x'));
    const longPluginNames = groupings.get(resolve(testDir, 'skills/z'));
    expect(pluginNames?.[0]).not.toContain('\x1b');
    expect(pluginNames).toEqual(['evilplugin']);
    expect(groupings.has(resolve(testDir, 'skills/y'))).toBe(false);
    expect(longPluginNames?.[0]).not.toContain('\x1b');
    expect(longPluginNames).toEqual(['long--plugin']);
    expect(elapsedMs).toBeLessThan(500);
  });

  it('preserves all plugin groups for a skill listed under multiple plugins and merges same-name duplicates', async () => {
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    mkdirSync(join(testDir, 'skills/xlsx'), { recursive: true });
    mkdirSync(join(testDir, 'skills/docx'), { recursive: true });
    mkdirSync(join(testDir, 'plugins/nested/skills/deep'), { recursive: true });
    writeFileSync(
      join(testDir, 'skills/xlsx/SKILL.md'),
      '---\nname: xlsx\ndescription: Spreadsheet skill\n---\n'
    );
    writeFileSync(
      join(testDir, 'skills/docx/SKILL.md'),
      '---\nname: docx\ndescription: Document skill\n---\n'
    );
    writeFileSync(
      join(testDir, 'plugins/nested/skills/deep/SKILL.md'),
      '---\nname: xlsx\ndescription: Duplicate xlsx in another plugin\n---\n'
    );
    writeFileSync(
      join(testDir, '.claude-plugin/marketplace.json'),
      JSON.stringify({
        plugins: [
          {
            name: 'document-skills',
            source: './',
            skills: ['./skills/xlsx', './skills/docx', './skills/xlsx'],
          },
          {
            name: 'office-tools',
            source: './',
            skills: ['./skills/xlsx'],
          },
          {
            name: 'nested-plugin',
            source: './plugins/nested',
            skills: ['./skills/deep'],
          },
        ],
      })
    );

    const groupings = await getPluginGroupings(testDir);
    expect(groupings.get(resolve(testDir, 'skills/xlsx'))).toEqual([
      'document-skills',
      'office-tools',
    ]);
    expect(groupings.get(resolve(testDir, 'skills/docx'))).toEqual(['document-skills']);
    expect(groupings.get(resolve(testDir, 'plugins/nested/skills/deep'))).toEqual([
      'nested-plugin',
    ]);

    const skills = await discoverSkills(testDir);
    const byName = new Map(skills.map((skill) => [skill.name, skill.pluginNames]));
    expect(byName.get('docx')).toEqual(['document-skills']);
    expect(byName.get('xlsx')).toEqual(['document-skills', 'office-tools', 'nested-plugin']);
  });

  it('deduplicates many distinct plugin names in linear time while preserving order across same-name merges', async () => {
    const countPerDir = 10_000;
    mkdirSync(join(testDir, '.claude-plugin'), { recursive: true });
    mkdirSync(join(testDir, 'skills/shared-a'), { recursive: true });
    mkdirSync(join(testDir, 'skills/shared-b'), { recursive: true });
    writeFileSync(
      join(testDir, 'skills/shared-a/SKILL.md'),
      '---\nname: shared-skill\ndescription: First shared dir\n---\n'
    );
    writeFileSync(
      join(testDir, 'skills/shared-b/SKILL.md'),
      '---\nname: shared-skill\ndescription: Second shared dir\n---\n'
    );

    const plugins: Array<{ name: string; source: string; skills: string[] }> = [];
    for (let i = 0; i < countPerDir; i++) {
      plugins.push({ name: `plugin-a-${i}`, source: './', skills: ['./skills/shared-a'] });
    }
    // Duplicate of first plugin on shared-a must not move or duplicate it.
    plugins.push({ name: 'plugin-a-0', source: './', skills: ['./skills/shared-a'] });
    // Overlap with shared-a plus distinct plugins on shared-b to exercise cross-dir merging.
    plugins.push({ name: 'plugin-a-0', source: './', skills: ['./skills/shared-b'] });
    for (let i = 0; i < countPerDir; i++) {
      plugins.push({ name: `plugin-b-${i}`, source: './', skills: ['./skills/shared-b'] });
    }

    writeFileSync(join(testDir, '.claude-plugin/marketplace.json'), JSON.stringify({ plugins }));

    const start = performance.now();
    const skills = await discoverSkills(testDir);
    const elapsedMs = performance.now() - start;

    expect(skills).toHaveLength(1);
    const merged = skills[0]?.pluginNames;
    expect(merged).toHaveLength(countPerDir * 2);
    expect(merged?.[0]).toBe('plugin-a-0');
    expect(merged?.[countPerDir - 1]).toBe(`plugin-a-${countPerDir - 1}`);
    expect(merged?.[countPerDir]).toBe('plugin-b-0');
    expect(merged?.[countPerDir * 2 - 1]).toBe(`plugin-b-${countPerDir - 1}`);
    expect(elapsedMs).toBeLessThan(3000);
  });
});
