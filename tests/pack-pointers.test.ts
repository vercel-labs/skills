import { mkdir, mkdtemp, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { getPackSkillPointer } from '../src/commands/add/well-known.ts';
import { collectSkillsShFiles, computeSkillsShTreeHash } from '../src/sources/skills-sh.ts';
import type { WellKnownSkill } from '../src/sources/wellknown.ts';

function packSkill(source?: unknown): WellKnownSkill {
  return {
    name: 'stageshow',
    description: 'Faux product UI',
    content: '',
    installName: 'stageshow',
    sourceUrl: 'https://skills.sh/p/abc/.well-known/skills/stageshow/SKILL.md',
    providerId: 'well-known',
    sourceIdentifier: 'skills.sh',
    files: new Map([['SKILL.md', '---\nname: stageshow\n---\n']]),
    indexEntry: {
      name: 'stageshow',
      description: 'Faux product UI',
      files: ['SKILL.md'],
      ...(source === undefined ? {} : { source }),
    } as WellKnownSkill['indexEntry'],
  };
}

const HASH = 'a'.repeat(64);

describe('getPackSkillPointer', () => {
  it('reads the original repo for public pack skills', () => {
    expect(
      getPackSkillPointer(
        packSkill({ repo: 'benjitaylor/skills', skill: 'stageshow', treeHash: HASH })
      )
    ).toEqual({ repo: 'benjitaylor/skills', skill: 'stageshow', treeHash: HASH });
  });
});

describe('skills.sh tree hash', () => {
  it('reads text files only, skipping symlinks and excluded dirs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skills-sh-hash-'));
    await writeFile(join(dir, 'SKILL.md'), '---\nname: demo\n---\n');
    await mkdir(join(dir, 'kit'));
    await writeFile(join(dir, 'kit', 'a.tsx'), 'export const a = 1;');
    await writeFile(join(dir, 'logo.png'), Buffer.from([0x89, 0x50]));
    await mkdir(join(dir, 'node_modules'));
    await writeFile(join(dir, 'node_modules', 'x.js'), 'ignored');
    await symlink(join(dir, 'kit', 'a.tsx'), join(dir, 'link.tsx'));
    const files = await collectSkillsShFiles(dir);
    expect(files.map((f) => f.path).sort()).toEqual(['SKILL.md', 'kit/a.tsx']);
  });

  it('matches the leaderboard implementation (lib/pack-tree-hash.ts)', () => {
    // Vector produced by the leaderboard's computeTreeHash for the same files.
    expect(
      computeSkillsShTreeHash([
        { path: 'SKILL.md', contents: '---\nname: demo\n---\n' },
        { path: 'kit/a.tsx', contents: 'export const a = 1;' },
        { path: 'é.md', contents: 'ünï\0code' },
      ])
    ).toBe('bdba12bbdf840b14d7670ebaa0585309bf922a4b0a070f220038cffbd90569cc');
  });
});
