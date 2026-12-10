import { describe, expect, it } from 'vitest';
import { getSkillFolderHashFromTree, type RepoTree } from '../src/sources/blob.ts';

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
