import { describe, it, expect } from 'vitest';
import {
  findSkillMdPaths,
  getSkillFolderHashFromTree,
  type RepoTree,
} from '../src/sources/blob.ts';

function makeTree(paths: string[]): RepoTree {
  return {
    sha: 'root-sha',
    branch: 'main',
    tree: paths.map((path) => ({ path, type: 'blob', sha: `sha-${path}` })),
  };
}

describe('findSkillMdPaths — exact entrypoint filename', () => {
  it.each(['NOT-SKILL.md', 'docs/my-skill.md', 'skills/demo/old-SKILL.md'])(
    'does not discover %s as a skill through the recursive fallback',
    (path) => {
      expect(findSkillMdPaths(makeTree([path]))).toEqual([]);
    }
  );

  it('keeps genuine case-insensitive entrypoints without including lookalikes', () => {
    const tree = makeTree([
      'SKILL.md',
      'NOT-SKILL.md',
      'skills/demo/skill.md',
      'docs/example/SkIlL.mD',
      'docs/example/old-SKILL.md',
    ]);

    expect(findSkillMdPaths(tree)).toEqual(['SKILL.md', 'skills/demo/skill.md']);
  });

  it('filters lookalikes inside an explicitly requested subtree', () => {
    const tree = makeTree(['docs/demo/old-SKILL.md', 'docs/demo/nested/SKILL.md']);

    expect(findSkillMdPaths(tree, 'docs/demo')).toEqual(['docs/demo/nested/SKILL.md']);
  });
});

describe('getSkillFolderHashFromTree — case-insensitive skillPath lookup', () => {
  it('resolves folder hash when filename or directory casing differs uniquely', () => {
    const tree: RepoTree = {
      sha: 'root-sha',
      branch: 'main',
      tree: [
        { path: 'logs-support', type: 'tree', sha: 'folder-sha' },
        { path: 'logs-support/skill.md', type: 'blob', sha: 'blob-sha' },
      ],
    };

    expect(getSkillFolderHashFromTree(tree, 'logs-support/skill.md')).toBe('folder-sha');
    expect(getSkillFolderHashFromTree(tree, 'logs-support/SKILL.md')).toBe('folder-sha');
    expect(getSkillFolderHashFromTree(tree, 'Logs-Support/SKILL.md')).toBe('folder-sha');
    expect(getSkillFolderHashFromTree(tree, 'skill.md')).toBe('root-sha');
  });

  it('returns null when multiple folders differ only by casing and none matches exactly', () => {
    const tree: RepoTree = {
      sha: 'root-sha',
      branch: 'main',
      tree: [
        { path: 'logs-support', type: 'tree', sha: 'lower-sha' },
        { path: 'Logs-Support', type: 'tree', sha: 'title-sha' },
      ],
    };

    expect(getSkillFolderHashFromTree(tree, 'LOGS-SUPPORT/SKILL.md')).toBeNull();
    expect(getSkillFolderHashFromTree(tree, 'logs-support/SKILL.md')).toBe('lower-sha');
  });
});
