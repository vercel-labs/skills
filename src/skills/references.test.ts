import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Skill } from '../types.ts';
import {
  buildSiblingRenameMap,
  detectCrossSkillReferences,
  rewriteCrossSkillReferences,
} from './references.ts';

describe('cross-skill references', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `skills-refs-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('buildSiblingRenameMap combines lockSkills and selected skills with current taking precedence', () => {
    const skills: Skill[] = [
      { name: 'my-review', description: 'Review', path: '/tmp/review', renamedFrom: 'review' },
      { name: 'plain', description: 'Plain', path: '/tmp/plain' },
    ];
    const lockSkills = {
      'old-review': { skillName: 'review' },
      'my-teach': { skillName: 'teach' },
      unrenamed: {},
    };

    const map = buildSiblingRenameMap(skills, lockSkills);
    expect(map.get('review')).toBe('my-review');
    expect(map.get('teach')).toBe('my-teach');
    expect(map.has('plain')).toBe(false);
    expect(map.has('unrenamed')).toBe(false);
  });

  it('detectCrossSkillReferences matches all 4 patterns and skips non-siblings, self, and slash-backtick duplicates', async () => {
    const skillDir = join(testDir, 'my-plan');
    const subDir = join(skillDir, 'docs');
    const gitDir = join(skillDir, '.git');
    const nmDir = join(skillDir, 'node_modules');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(gitDir, { recursive: true });
    mkdirSync(nmDir, { recursive: true });

    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: my-plan',
        'description: Planning skill',
        '---',
        '',
        'See [teach](../teach/SKILL.md) and [teach-more](../teach-more/SKILL.md).',
        'Run /teach, then /plan (self), or /teach-more (non-sibling).',
        'Also run `/teach` in backticks without double counting.',
        'Invoke the Skill tool with "review" or \'teach\'.',
        'Use `teach` and `review` directly, not `other` or `plan`.',
      ].join('\n'),
      'utf-8'
    );

    writeFileSync(
      join(subDir, 'notes.md'),
      'Nested link ../review/guide.md and /review.\n',
      'utf-8'
    );

    // Ignored directories and non-markdown files
    writeFileSync(join(gitDir, 'ignored.md'), 'See ../teach/SKILL.md\n', 'utf-8');
    writeFileSync(join(nmDir, 'ignored.md'), 'See ../teach/SKILL.md\n', 'utf-8');
    writeFileSync(join(skillDir, 'script.txt'), 'See ../teach/SKILL.md\n', 'utf-8');

    const siblingNames = new Set(['teach', 'review', 'plan']);
    const renameMap = new Map([['teach', 'my-teach']]);

    const matches = await detectCrossSkillReferences(skillDir, siblingNames, renameMap, 'plan');

    expect(matches).toEqual([
      {
        file: 'SKILL.md',
        line: 6,
        oldName: 'teach',
        newName: 'my-teach',
        kind: 'relative-link',
      },
      {
        file: 'SKILL.md',
        line: 7,
        oldName: 'teach',
        newName: 'my-teach',
        kind: 'slash-command',
      },
      {
        file: 'SKILL.md',
        line: 8,
        oldName: 'teach',
        newName: 'my-teach',
        kind: 'slash-command',
      },
      {
        file: 'SKILL.md',
        line: 9,
        oldName: 'review',
        kind: 'skill-tool',
      },
      {
        file: 'SKILL.md',
        line: 10,
        oldName: 'teach',
        newName: 'my-teach',
        kind: 'backtick',
      },
      {
        file: 'SKILL.md',
        line: 10,
        oldName: 'review',
        kind: 'backtick',
      },
      {
        file: 'docs/notes.md',
        line: 1,
        oldName: 'review',
        kind: 'relative-link',
      },
      {
        file: 'docs/notes.md',
        line: 1,
        oldName: 'review',
        kind: 'slash-command',
      },
    ]);
  });

  it('skips symlinked files and symlinked skillDir', async () => {
    const skillDir = join(testDir, 'real-skill');
    const outsideDir = join(testDir, 'outside');
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const outsideMd = join(outsideDir, 'secret.md');
    writeFileSync(outsideMd, 'See ../teach/SKILL.md and /teach\n', 'utf-8');
    writeFileSync(join(skillDir, 'SKILL.md'), 'Clean file.\n', 'utf-8');

    const linkedMd = join(skillDir, 'linked.md');
    const linkedDir = join(testDir, 'linked-skill');
    let symlinksCreated = false;
    try {
      symlinkSync(outsideMd, linkedMd);
      symlinkSync(skillDir, linkedDir, 'dir');
      symlinksCreated = true;
    } catch {
      // Symlink creation may require elevated privileges on Windows without Developer Mode.
    }

    if (!symlinksCreated) return;

    const siblingNames = new Set(['teach']);
    const renameMap = new Map([['teach', 'my-teach']]);

    expect(await detectCrossSkillReferences(skillDir, siblingNames, renameMap)).toEqual([]);
    expect(await detectCrossSkillReferences(linkedDir, siblingNames, renameMap)).toEqual([]);

    const rewriteFromLinked = await rewriteCrossSkillReferences(linkedDir, renameMap);
    expect(rewriteFromLinked).toEqual({ filesModified: 0, replacements: 0 });
    expect(readFileSync(outsideMd, 'utf-8')).toBe('See ../teach/SKILL.md and /teach\n');
  });

  it('rewriteCrossSkillReferences rewrites known renames across all 4 patterns and preserves self/unknowns', async () => {
    const skillDir = join(testDir, 'my-plan');
    mkdirSync(skillDir, { recursive: true });

    const skillMd = join(skillDir, 'SKILL.md');
    const untouchedMd = join(skillDir, 'untouched.md');
    writeFileSync(
      skillMd,
      [
        'Link: [teach](../teach/SKILL.md) and [self](../plan/SKILL.md) and [other](../teach-more/SKILL.md)',
        'Slash: /teach, `/teach`, /plan, /teach-more, /review',
        'Tool: Use the Skill tool with "teach" and Skill tool \'plan\'',
        'Backtick: `teach` and `plan` and `review`',
      ].join('\r\n'),
      'utf-8'
    );
    writeFileSync(untouchedMd, 'No sibling references here.\n', 'utf-8');

    const renameMap = new Map([
      ['teach', 'my-teach'],
      ['plan', 'my-plan'],
    ]);

    const result = await rewriteCrossSkillReferences(skillDir, renameMap, 'plan');
    expect(result).toEqual({ filesModified: 1, replacements: 5 });

    expect(readFileSync(skillMd, 'utf-8')).toBe(
      [
        'Link: [teach](../my-teach/SKILL.md) and [self](../plan/SKILL.md) and [other](../teach-more/SKILL.md)',
        'Slash: /my-teach, `/my-teach`, /plan, /teach-more, /review',
        'Tool: Use the Skill tool with "my-teach" and Skill tool \'plan\'',
        'Backtick: `my-teach` and `plan` and `review`',
      ].join('\r\n')
    );
    expect(readFileSync(untouchedMd, 'utf-8')).toBe('No sibling references here.\n');
  });
});
