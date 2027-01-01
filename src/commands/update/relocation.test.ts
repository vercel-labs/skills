import { describe, expect, it } from 'vitest';
import { resolveSkillLocations } from './relocation.ts';

const lock = (skillPath: string) => ({
  'swiftui-expert-skill': { skillPath },
});

describe('resolveSkillLocations', () => {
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
});
