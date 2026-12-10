/**
 * Tests for catalog layouts (`skills/<category>/[<category>/]<skill>/SKILL.md`).
 *
 * Every skill in a catalog should be discovered regardless of what its
 * categories are called or what else sits in the container, including when
 * the `skills` directory itself is the path passed to `skills add`.
 *
 * See: https://github.com/vercel-labs/skills/issues/2528
 */

import { describe, expect, it } from 'vitest';
import { findSkillMdPaths, type RepoTree, type TreeEntry } from '../src/sources/blob.ts';

function makeTree(paths: string[]): RepoTree {
  const entries: TreeEntry[] = paths.map((path) => ({
    path,
    type: 'blob',
    sha: 'sha-' + path.replace(/[^a-z0-9]/gi, '_'),
  }));
  return { sha: 'root-sha', branch: 'main', tree: entries };
}

describe('findSkillMdPaths — catalog layouts', () => {
  it('walks a skills subpath like any other container', () => {
    const tree = makeTree([
      'skills/aaa-probe/SKILL.md',
      'skills/build/check/SKILL.md',
      'skills/frontend/react/hooks/SKILL.md',
      'skills/level-1/level-2/level-3/deep/SKILL.md',
      'other/category/out-of-scope/SKILL.md',
    ]);

    expect(findSkillMdPaths(tree, 'skills').sort()).toEqual([
      'skills/aaa-probe/SKILL.md',
      'skills/build/check/SKILL.md',
      'skills/frontend/react/hooks/SKILL.md',
    ]);

    const nestedTree = makeTree([
      'packages/app/skills/build/check/SKILL.md',
      'packages/app/skills/frontend/react/hooks/SKILL.md',
    ]);
    expect(findSkillMdPaths(nestedTree, 'packages/app/skills').sort()).toEqual([
      'packages/app/skills/build/check/SKILL.md',
      'packages/app/skills/frontend/react/hooks/SKILL.md',
    ]);
  });
});
