import { describe, expect, it } from 'vitest';
import { parseSkillsField } from '../src/skills/package-field.ts';

describe('parseSkillsField', () => {
  it('rejects sources that are not git-hosted', () => {
    expect(
      parseSkillsField(['./local', 'https://example.com/skills'], 'my-pack').errors.map(
        (e) => e.message
      )
    ).toEqual([
      'my-pack: "./local" is not a git source',
      'my-pack: "https://example.com/skills" is not a git source',
    ]);
  });

  it('rejects a ref on a source that already has one', () => {
    expect(
      parseSkillsField(
        [
          { source: 'owner/repo#v1', ref: 'v2' },
          { source: 'https://github.com/o/r/tree/main/x', ref: 'v2' },
        ],
        '.'
      ).errors.map((e) => e.message)
    ).toEqual([
      '.: "owner/repo#v1" already has a ref; remove "ref"',
      '.: "https://github.com/o/r/tree/main/x" already has a ref; remove "ref"',
    ]);
  });

  it('rejects malformed entries and keeps the valid ones', () => {
    const parsed = parseSkillsField(
      [42, { skills: ['a'] }, { source: 'npm:x', skills: 'a' }, 'npm:ok'],
      '.'
    );
    expect(parsed.errors.map((e) => e.message)).toEqual([
      '.: invalid "skills" entry 42',
      '.: invalid "skills" entry {"skills":["a"]}',
      '.: invalid "skills" entry {"source":"npm:x","skills":"a"}',
    ]);
    expect(parsed.npm).toEqual([{ package: 'ok', skills: [] }]);
  });
});
