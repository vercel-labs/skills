import { describe, expect, it } from 'vitest';
import { resolveSkillLocations, resolveTreeSkillPath } from './relocation.ts';

const lock = (skillPath: string) => ({
  'swiftui-expert-skill': { skillPath },
});

describe('resolveSkillLocations', () => {
  it('keeps an unchanged exact path', () => {
    const result = resolveSkillLocations(
      ['swiftui-expert-skill'],
      lock('skills/swiftui-expert-skill/SKILL.md'),
      [
        {
          name: 'swiftui-expert-skill',
          skillPath: 'skills/swiftui-expert-skill/SKILL.md',
        },
      ]
    );

    expect(result.resolvedPaths.get('swiftui-expert-skill')).toBe(
      'skills/swiftui-expert-skill/SKILL.md'
    );
    expect(result.deletedSkills).toEqual([]);
    expect(result.ambiguousSkills).toEqual([]);
  });

  it('resolves a uniquely relocated skill by name', () => {
    const result = resolveSkillLocations(
      ['swiftui-expert-skill'],
      lock('swiftui-expert-skill/SKILL.md'),
      [
        {
          name: 'swiftui-expert-skill',
          skillPath: 'skills/swiftui-expert-skill/SKILL.md',
        },
      ]
    );

    expect(result.resolvedPaths.get('swiftui-expert-skill')).toBe(
      'skills/swiftui-expert-skill/SKILL.md'
    );
    expect(result.deletedSkills).toEqual([]);
  });

  it('matches normalized skill names', () => {
    const result = resolveSkillLocations(
      ['SwiftUI Expert Skill'],
      { 'SwiftUI Expert Skill': { skillPath: 'old/location/SKILL.md' } },
      [
        {
          name: 'swiftui_expert_skill',
          skillPath: 'new/location/SKILL.md',
        },
      ]
    );

    expect(result.resolvedPaths.get('SwiftUI Expert Skill')).toBe('new/location/SKILL.md');
  });

  it('marks a missing skill as deleted', () => {
    const result = resolveSkillLocations(
      ['swiftui-expert-skill'],
      lock('swiftui-expert-skill/SKILL.md'),
      []
    );

    expect(result.deletedSkills).toEqual(['swiftui-expert-skill']);
    expect(result.resolvedPaths.size).toBe(0);
  });

  it('fails closed when multiple current paths have the same name', () => {
    const result = resolveSkillLocations(
      ['swiftui-expert-skill'],
      lock('old/swiftui-expert-skill/SKILL.md'),
      [
        {
          name: 'swiftui-expert-skill',
          skillPath: 'skills/swiftui-expert-skill/SKILL.md',
        },
        {
          name: 'swiftui-expert-skill',
          skillPath: 'plugins/swiftui-expert-skill/SKILL.md',
        },
      ]
    );

    expect(result.ambiguousSkills).toEqual(['swiftui-expert-skill']);
    expect(result.deletedSkills).toEqual([]);
    expect(result.resolvedPaths.size).toBe(0);
  });

  it('uses an exact locked path when a same-name mirror exists', () => {
    const result = resolveSkillLocations(
      ['swiftui-expert-skill'],
      lock('skills/swiftui-expert-skill/SKILL.md'),
      [
        {
          name: 'swiftui-expert-skill',
          skillPath: 'skills/swiftui-expert-skill/SKILL.md',
        },
        {
          name: 'swiftui-expert-skill',
          skillPath: 'plugins/swiftui-expert-skill/SKILL.md',
        },
      ]
    );

    expect(result.resolvedPaths.get('swiftui-expert-skill')).toBe(
      'skills/swiftui-expert-skill/SKILL.md'
    );
    expect(result.deletedSkills).toEqual([]);
    expect(result.ambiguousSkills).toEqual([]);
  });

  it('normalizes path separators before exact matching', () => {
    const result = resolveSkillLocations(
      ['swiftui-expert-skill'],
      lock('skills\\swiftui-expert-skill\\SKILL.md'),
      [
        {
          name: 'different-frontmatter-name',
          skillPath: 'skills/swiftui-expert-skill/SKILL.md',
        },
      ]
    );

    expect(result.resolvedPaths.get('swiftui-expert-skill')).toBe(
      'skills/swiftui-expert-skill/SKILL.md'
    );
    expect(result.deletedSkills).toEqual([]);
  });

  it('finds a renamed skill by the name its source uses', () => {
    const result = resolveSkillLocations(
      ['beta'],
      { beta: { skillPath: 'skills/alpha/SKILL.md', skillName: 'alpha' } },
      [{ name: 'alpha', skillPath: 'skills/moved/alpha/SKILL.md' }]
    );

    expect(result.resolvedPaths.get('beta')).toBe('skills/moved/alpha/SKILL.md');
    expect(result.deletedSkills).toEqual([]);
  });

  it('resolves a unique case-insensitive path match even when a same-name mirror exists', () => {
    const result = resolveSkillLocations(
      ['logs-support'],
      { 'logs-support': { skillPath: 'logs-support/SKILL.md' } },
      [
        { name: 'logs-support', skillPath: 'logs-support/skill.md' },
        { name: 'logs-support', skillPath: 'mirrors/logs-support/skill.md' },
      ]
    );

    expect(result.resolvedPaths.get('logs-support')).toBe('logs-support/skill.md');
    expect(result.deletedSkills).toEqual([]);
    expect(result.ambiguousSkills).toEqual([]);
  });

  it('fails closed as ambiguous when multiple case-colliding paths match', () => {
    const result = resolveSkillLocations(
      ['logs-support'],
      { 'logs-support': { skillPath: 'logs-support/SKILL.md' } },
      [
        { name: 'renamed-a', skillPath: 'logs-support/skill.md' },
        { name: 'renamed-b', skillPath: 'logs-support/Skill.md' },
        { name: 'logs-support', skillPath: 'mirrors/logs-support/SKILL.md' },
      ]
    );

    expect(result.resolvedPaths.size).toBe(0);
    expect(result.deletedSkills).toEqual([]);
    expect(result.ambiguousSkills).toEqual(['logs-support']);
  });
});

describe('resolveTreeSkillPath', () => {
  it('prefers an exact path when both exact and case-variant paths exist', () => {
    const paths = new Set(['logs-support/SKILL.md', 'logs-support/skill.md']);
    expect(resolveTreeSkillPath(paths, 'logs-support/SKILL.md')).toBe('logs-support/SKILL.md');
  });

  it('resolves a unique case-insensitive filename or directory match', () => {
    const paths = new Set(['logs-support/skill.md', 'other/SKILL.md']);
    expect(resolveTreeSkillPath(paths, 'logs-support/SKILL.md')).toBe('logs-support/skill.md');
    expect(resolveTreeSkillPath(paths, 'Logs-Support/SKILL.md')).toBe('logs-support/skill.md');
  });

  it('returns null when multiple case-variants exist without an exact match', () => {
    const paths = new Set(['logs-support/skill.md', 'logs-support/Skill.md']);
    expect(resolveTreeSkillPath(paths, 'logs-support/SKILL.md')).toBeNull();
  });

  it('returns null when no matching path exists', () => {
    const paths = new Set(['other/skill.md']);
    expect(resolveTreeSkillPath(paths, 'logs-support/SKILL.md')).toBeNull();
  });
});
