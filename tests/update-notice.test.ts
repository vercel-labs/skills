import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getUpdateNotice } from '../src/update-notice.ts';
import * as blob from '../src/blob.ts';
import * as localLock from '../src/local-lock.ts';
import * as skillLock from '../src/skill-lock.ts';

vi.mock('../src/blob.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/blob.ts')>()),
  fetchRepoTree: vi.fn(),
}));
vi.mock('../src/local-lock.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/local-lock.ts')>()),
  readLocalLock: vi.fn(),
}));
vi.mock('../src/skill-lock.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/skill-lock.ts')>()),
  readSkillLock: vi.fn(),
}));

const sha = (c: string) => c.repeat(40);

/** A repo tree whose `skills/<name>` folders have the given tree SHAs. */
function tree(folders: Record<string, string>): blob.RepoTree {
  return {
    sha: sha('f'),
    branch: 'main',
    tree: Object.entries(folders).map(([name, hash]) => ({
      path: `skills/${name}`,
      type: 'tree',
      sha: hash,
    })),
  };
}

function globalEntry(name: string, hash: string, source = 'owner/repo') {
  return {
    source,
    sourceType: 'github',
    sourceUrl: `https://github.com/${source}`,
    skillPath: `skills/${name}/SKILL.md`,
    skillFolderHash: hash,
    installedAt: '',
    updatedAt: '',
  };
}

describe('getUpdateNotice', () => {
  beforeEach(() => vi.resetAllMocks());

  it('counts global GitHub skills whose folder hash changed upstream', async () => {
    vi.mocked(skillLock.readSkillLock).mockResolvedValue({
      version: 3,
      skills: {
        a: globalEntry('a', sha('1')),
        b: globalEntry('b', sha('2')),
        c: globalEntry('c', sha('3')),
        // Not a GitHub tree SHA, so it cannot be compared
        d: { ...globalEntry('d', 'abc'), sourceType: 'git' },
      },
    });
    vi.mocked(blob.fetchRepoTree).mockResolvedValue(
      tree({ a: sha('1'), b: sha('9'), c: sha('8'), d: sha('7') })
    );

    expect(await getUpdateNotice(true)).toBe(
      '2 global skills have new updates. Run `npx skills update -g` to update them.'
    );
    // One request per repo and ref
    expect(blob.fetchRepoTree).toHaveBeenCalledTimes(1);
  });

  it('compares project skills against the tree at their locked commit', async () => {
    vi.mocked(localLock.readLocalLock).mockResolvedValue({
      version: 2,
      skills: {
        a: {
          source: 'owner/repo',
          sourceType: 'github',
          skillPath: 'skills/a/SKILL.md',
          commit: sha('c'),
          computedHash: 'x',
        },
        b: {
          source: 'owner/repo',
          sourceType: 'github',
          skillPath: 'skills/b/SKILL.md',
          commit: sha('c'),
          computedHash: 'y',
        },
      },
    });
    vi.mocked(blob.fetchRepoTree).mockImplementation(async (_repo, ref) =>
      ref === sha('c') ? tree({ a: sha('1'), b: sha('2') }) : tree({ a: sha('1'), b: sha('5') })
    );

    expect(await getUpdateNotice(false, '/project')).toBe(
      '1 project skill has new updates. Run `npx skills update -p` to update them.'
    );
  });

  it('prints nothing when everything is current or the check fails', async () => {
    vi.mocked(skillLock.readSkillLock).mockResolvedValue({
      version: 3,
      skills: { a: globalEntry('a', sha('1')) },
    });
    vi.mocked(blob.fetchRepoTree).mockResolvedValue(tree({ a: sha('1') }));
    expect(await getUpdateNotice(true)).toBeNull();

    vi.mocked(blob.fetchRepoTree).mockRejectedValue(new Error('offline'));
    expect(await getUpdateNotice(true)).toBeNull();

    vi.mocked(skillLock.readSkillLock).mockRejectedValue(new Error('invalid lock'));
    expect(await getUpdateNotice(true)).toBeNull();
  });
});
