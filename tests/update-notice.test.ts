import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getUpdateNotice } from '../src/commands/update/notice.ts';
import * as skillLock from '../src/lock/global.ts';
import * as localLock from '../src/lock/local.ts';

vi.mock('../src/lock/local.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lock/local.ts')>()),
  readLocalLock: vi.fn(),
}));
vi.mock('../src/lock/global.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lock/global.ts')>()),
  readSkillLock: vi.fn(),
}));

const sha = (c: string) => c.repeat(40);

/** A Trees API response whose `skills/<name>` folders have the given tree SHAs. */
function treeResponse(folders: Record<string, string>, remaining = '50'): Response {
  const tree = Object.entries(folders).map(([name, hash]) => ({
    path: `skills/${name}`,
    type: 'tree',
    sha: hash,
  }));
  return new Response(JSON.stringify({ sha: sha('f'), tree }), {
    status: 200,
    headers: { 'x-ratelimit-remaining': remaining },
  });
}

function globalEntry(name: string, hash: string) {
  return {
    source: 'owner/repo',
    sourceType: 'github',
    sourceUrl: 'https://github.com/owner/repo',
    skillPath: `skills/${name}/SKILL.md`,
    skillFolderHash: hash,
    installedAt: '',
    updatedAt: '',
  };
}

const fetchMock = vi.fn<typeof fetch>();
const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

function setInteractive(interactive: boolean) {
  process.stdin.isTTY = interactive;
  process.stdout.isTTY = interactive;
}

describe('getUpdateNotice', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    for (const name of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE']) vi.stubEnv(name, '');
    setInteractive(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    process.stdin.isTTY = tty.stdin;
    process.stdout.isTTY = tty.stdout;
  });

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
    fetchMock.mockImplementation(async () =>
      treeResponse({ a: sha('1'), b: sha('9'), c: sha('8') })
    );

    expect(await getUpdateNotice(true)).toBe(
      '2 global skills have new updates. Run `npx skills update -g` to update them.'
    );
    // One anonymous request per repo and ref
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.github.com/repos/owner/repo/git/trees/HEAD?recursive=1');
    expect(init?.headers).not.toHaveProperty('Authorization');

    // Skills the running install is rewriting are left out
    expect(await getUpdateNotice(true, { exclude: ['b'] })).toBe(
      '1 global skill has new updates. Run `npx skills update -g` to update them.'
    );
  });

  it.each([
    ['HTTP 503', () => new Response(null, { status: 503 })],
    [
      'a network failure',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
    ['an invalid tree', () => Response.json({})],
  ] as const)('discards updates from other repos after %s', async (_, fail) => {
    vi.mocked(skillLock.readSkillLock).mockResolvedValue({
      version: 3,
      skills: {
        a: globalEntry('a', sha('1')),
        b: { ...globalEntry('b', sha('2')), source: 'other/repo' },
      },
    });
    vi.stubEnv('SKILLS_CLONE_CONCURRENCY', '1');
    fetchMock
      .mockResolvedValueOnce(treeResponse({ a: sha('9') }))
      .mockImplementationOnce(async () => fail());

    expect(await getUpdateNotice(true)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('skips partial update counts from truncated GitHub trees', async () => {
    vi.mocked(skillLock.readSkillLock).mockResolvedValue({
      version: 3,
      skills: { a: globalEntry('a', sha('1')), b: globalEntry('b', sha('2')) },
    });
    const partial = await treeResponse({ a: sha('9') }).json();
    fetchMock.mockResolvedValue(Response.json({ ...partial, truncated: true }));

    expect(await getUpdateNotice(true)).toBeNull();
  });

  it('compares project skills against the tree at their locked commit', async () => {
    const entry = (name: string) => ({
      source: 'owner/repo',
      sourceType: 'github',
      skillPath: `skills/${name}/SKILL.md`,
      commit: sha('c'),
      computedHash: 'x',
    });
    vi.mocked(localLock.readLocalLock).mockResolvedValue({
      version: 2,
      skills: { a: entry('a'), b: entry('b') },
    });
    fetchMock.mockImplementation(async (url) =>
      String(url).includes(sha('c'))
        ? treeResponse({ a: sha('1'), b: sha('2') })
        : treeResponse({ a: sha('1'), b: sha('5') })
    );

    expect(await getUpdateNotice(false, { cwd: '/project' })).toBe(
      '1 project skill has new updates. Run `npx skills update -p` to update them.'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['low remaining quota', treeResponse({ a: sha('9'), b: sha('9') }, '3')],
    ['HTTP 403', new Response(null, { status: 403 })],
    ['HTTP 429', new Response(null, { status: 429 })],
  ] as const)('stops checking other repos and skips the notice on %s', async (_, response) => {
    vi.mocked(skillLock.readSkillLock).mockResolvedValue({
      version: 3,
      skills: {
        a: globalEntry('a', sha('1')),
        b: { ...globalEntry('b', sha('2')), source: 'other/repo' },
      },
    });
    // One request at a time, so the low rate limit is seen before the second repo
    vi.stubEnv('SKILLS_CLONE_CONCURRENCY', '1');
    fetchMock.mockResolvedValue(response);

    expect(await getUpdateNotice(true)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
