/**
 * Tests for the lazy auth fallback in `fetchRepoTree`.
 *
 * The key behavior under test: authentication is attempted only after GitHub
 * returns a rate limit or an anonymous private-repository response. Explicit
 * tokens stay out of requests that do not need authentication, and stored
 * GitHub CLI credentials are used through `gh api` without being exported.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importActual) => {
  const actual = await importActual<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn() };
});

import {
  MAX_TREE_SKILL_API_FALLBACKS,
  fetchRepoTree,
  fetchTreeCommit,
  fetchTreeFile,
  fetchTreeSkillFrontmatter,
  fetchTreeSkillFrontmatters,
  resetRepoTreeAuthState,
  tryBlobInstall,
} from '../src/sources/blob.ts';

const SAMPLE_TREE = {
  sha: 'deadbeef',
  tree: [
    { path: 'README.md', type: 'blob', sha: 'aaaa' },
    { path: 'skills', type: 'tree', sha: 'bbbb' },
  ],
};

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function rateLimitResponse(): Response {
  return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
    status: 403,
    headers: {
      'content-type': 'application/json',
      'x-ratelimit-remaining': '0',
    },
  });
}

function notFoundResponse(): Response {
  return new Response(JSON.stringify({ message: 'Not Found' }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
}

function mockGhApiError(message = 'gh is not authenticated'): void {
  vi.mocked(execFile).mockImplementationOnce(((...args: unknown[]) => {
    const callback = args.at(-1) as (error: Error | null, stdout: string, stderr: string) => void;
    callback(Object.assign(new Error(message), { code: 1 }), '', message);
  }) as typeof execFile);
}

function mockGhApiSuccess(body: unknown): void {
  vi.mocked(execFile).mockImplementationOnce(((...args: unknown[]) => {
    const callback = args.at(-1) as (error: Error | null, stdout: string, stderr: string) => void;
    callback(null, JSON.stringify(body), '');
  }) as typeof execFile);
}

describe('fetchRepoTree lazy auth fallback', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    resetRepoTreeAuthState();
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    vi.mocked(execFile).mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  it('falls back to cloning a truncated HEAD without trying a different branch', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse({ ...SAMPLE_TREE, truncated: true }))
      .mockResolvedValueOnce(okResponse(SAMPLE_TREE));

    expect(await fetchRepoTree('owner/repo')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns null gracefully when a private repo 404s and no token resolver is provided', async () => {
    fetchMock.mockResolvedValueOnce(notFoundResponse());
    mockGhApiError();

    const result = await fetchRepoTree('private/repo', 'master');

    expect(result).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses the configured GitHub Enterprise hostname for GitHub CLI API access', async () => {
    vi.stubEnv('GH_HOST', 'github.example.com');
    fetchMock.mockResolvedValueOnce(notFoundResponse());
    mockGhApiSuccess(SAMPLE_TREE);

    const result = await fetchRepoTree('private/repo', 'main', () => null);

    expect(result?.sha).toBe('deadbeef');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://github.example.com/api/v3/repos/private/repo/git/trees/main?recursive=1',
      expect.any(Object)
    );
    const [, args] = vi.mocked(execFile).mock.calls[0]!;
    expect(args).toEqual(expect.arrayContaining(['--hostname', 'github.example.com']));
  });

  it('keeps tryBlobInstall on api.github.com when GH_HOST is set', async () => {
    vi.stubEnv('GH_HOST', 'ghe.corp.internal');
    fetchMock.mockImplementation(async () => notFoundResponse());
    // One `gh api` attempt per candidate branch (HEAD, main, master).
    for (let i = 0; i < 3; i++) mockGhApiError();

    const result = await tryBlobInstall('vercel/skills', { getToken: () => 'ghp_fake_token' });

    expect(result).toBeNull();
    expect(fetchMock).toHaveBeenCalled();
    for (const [url] of fetchMock.mock.calls) {
      expect(String(url).startsWith('https://api.github.com/')).toBe(true);
    }
    expect(execFile).toHaveBeenCalled();
    for (const [, args] of vi.mocked(execFile).mock.calls) {
      expect(args).toEqual(expect.arrayContaining(['--hostname', 'github.com']));
    }
  });

  it('returns null gracefully when a private repo 404s and no token resolver is provided', async () => {
    fetchMock.mockResolvedValueOnce(notFoundResponse());
    mockGhApiError();

    const result = await fetchRepoTree('private/repo', 'master');

    expect(result).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns null gracefully when rate-limited and no token resolver is provided', async () => {
    fetchMock.mockResolvedValueOnce(rateLimitResponse());
    mockGhApiError();

    const result = await fetchRepoTree('vercel/skills', 'main');

    expect(result).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns null gracefully when rate-limited and the resolver returns null', async () => {
    fetchMock.mockResolvedValueOnce(rateLimitResponse());
    const getToken = vi.fn(() => null);
    mockGhApiError();

    const result = await fetchRepoTree('vercel/skills', 'main', getToken);

    expect(result).toBeNull();
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it('after a rate-limit hit, subsequent calls skip straight to authenticated', async () => {
    // First call: unauth 403 + auth 200
    fetchMock
      .mockResolvedValueOnce(rateLimitResponse())
      .mockResolvedValueOnce(okResponse(SAMPLE_TREE))
      // Second call: should go directly to auth, no unauth attempt
      .mockResolvedValueOnce(okResponse({ ...SAMPLE_TREE, sha: 'cafef00d' }));

    const getToken = vi.fn(() => 'ghp_fake_token');

    const first = await fetchRepoTree('vercel/skills', 'main', getToken);
    const second = await fetchRepoTree('vercel/agent-skills', 'main', getToken);

    expect(first?.sha).toBe('deadbeef');
    expect(second?.sha).toBe('cafef00d');
    // 2 calls for first (unauth then auth) + 1 call for second (auth only) = 3
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Both of getToken's calls should return the same token; called once per fetchRepoTree
    expect(getToken).toHaveBeenCalledTimes(2);
    // Verify the second fetchRepoTree call used Authorization on its FIRST request
    const secondCallFirstInit = fetchMock.mock.calls[2]?.[1] as RequestInit;
    expect((secondCallFirstInit.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer ghp_fake_token'
    );
  });
});

describe('fetchTreeCommit', () => {
  const COMMIT = 'a'.repeat(40);
  const tree = { sha: 'deadbeef', branch: 'main', tree: [] };
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    resetRepoTreeAuthState();
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    vi.mocked(execFile).mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns null when the branch moved after the tree was fetched', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse([{ sha: COMMIT, commit: { tree: { sha: 'newer-tree' } } }])
    );

    expect(await fetchTreeCommit('vercel/skills', tree)).toBeNull();
  });

  it('asks for the default branch when the tree came from HEAD', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse([{ sha: COMMIT, commit: { tree: { sha: 'deadbeef' } } }])
    );

    expect(await fetchTreeCommit('vercel/skills', { ...tree, branch: 'HEAD' })).toBe(COMMIT);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.github.com/repos/vercel/skills/commits?per_page=1'
    );
  });
});

describe('fetchTreeSkillFrontmatter', () => {
  const BLOB = 'b'.repeat(40);
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    resetRepoTreeAuthState();
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    vi.mocked(execFile).mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const blobOf = (text: string) =>
    okResponse({ encoding: 'base64', content: Buffer.from(text).toString('base64') });

  it('reads the declared name and metadata from the blob at the tree commit', async () => {
    fetchMock.mockResolvedValueOnce(
      blobOf('---\nname: dev-copy\ndescription: D\nmetadata:\n  internal: true\n---\nBody\n')
    );

    expect(await fetchTreeSkillFrontmatter('vercel/skills', BLOB)).toEqual({
      name: 'dev-copy',
      metadata: { internal: true },
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.github.com/repos/vercel/skills/git/blobs/${BLOB}`
    );
  });

  it('returns null for an unreadable blob or a SKILL.md without a description', async () => {
    fetchMock.mockResolvedValueOnce(blobOf('---\nname: x\n---\n'));
    expect(await fetchTreeSkillFrontmatter('vercel/skills', BLOB)).toBeNull();

    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 500 }));
    expect(await fetchTreeSkillFrontmatter('vercel/skills', BLOB)).toBeNull();
    expect(await fetchTreeSkillFrontmatter('vercel/skills', 'not-a-sha')).toBeNull();
  });
});

describe('fetchTreeSkillFrontmatters', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof globalThis.fetch;

  const gitBlobHash = (content: string) =>
    createHash('sha1')
      .update(`blob ${Buffer.byteLength(content, 'utf8')}\0`)
      .update(content, 'utf8')
      .digest('hex');

  const blobOf = (text: string) =>
    okResponse({ encoding: 'base64', content: Buffer.from(text).toString('base64') });

  beforeEach(() => {
    resetRepoTreeAuthState();
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    vi.mocked(execFile).mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('fetches public github.com SKILL.md anonymously via raw.githubusercontent.com with gitBlobSha verification and zero REST API calls', async () => {
    const publicMd = '---\nname: public-skill\ndescription: Public skill\n---\nBody\n';
    const internalMd =
      '---\nname: dev-copy\ndescription: Dev\nmetadata:\n  internal: true\n---\nBody\n';
    const staleMd = '---\nname: stale-skill\ndescription: Old version\n---\n';
    const invalidMd = '---\nname: missing-description\n---\n';

    const publicSha = gitBlobHash(publicMd);
    const internalSha = gitBlobHash(internalMd);
    const expectedNewSha = 'c'.repeat(40);
    const invalidSha = gitBlobHash(invalidMd);

    fetchMock.mockImplementation(async (input: string) => {
      if (input.endsWith('/skills/my%20skill/SKILL.md')) return new Response(publicMd);
      if (input.endsWith('/.agents/skills/dev-copy/SKILL.md')) return new Response(internalMd);
      if (input.endsWith('/skills/stale/SKILL.md')) return new Response(staleMd);
      if (input.endsWith('/skills/invalid/SKILL.md')) return new Response(invalidMd);
      throw new Error(`Unexpected request: ${input}`);
    });

    const results = await fetchTreeSkillFrontmatters(
      'vercel/skills',
      'feat/v1 #2',
      [
        { path: 'skills/my skill/SKILL.md', blobSha: publicSha },
        { path: '.agents/skills/dev-copy/SKILL.md', blobSha: internalSha },
        { path: 'skills/stale/SKILL.md', blobSha: expectedNewSha },
        { path: 'skills/invalid/SKILL.md', blobSha: invalidSha },
      ],
      { getToken: () => 'ghp_must_never_leak_to_raw', host: 'github.com' }
    );

    expect(results).toEqual([
      { name: 'public-skill', metadata: undefined },
      { name: 'dev-copy', metadata: { internal: true } },
      null,
      null,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://raw.githubusercontent.com/vercel/skills/feat/v1%20%232/skills/my%20skill/SKILL.md'
    );
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/raw\.githubusercontent\.com\//);
      expect(String(url)).not.toContain('api.github.com');
      expect((init as RequestInit | undefined)?.headers).toBeUndefined();
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it('falls back to git/blobs/{sha} under MAX_TREE_SKILL_API_FALLBACKS on private repos and reuses token auth', async () => {
    const candidates = Array.from({ length: MAX_TREE_SKILL_API_FALLBACKS + 4 }, (_, i) => ({
      path: `skills/s${i}/SKILL.md`,
      blobSha: i.toString(16).padStart(40, 'a'),
    }));

    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (input.startsWith('https://raw.githubusercontent.com/')) {
        expect(headers.Authorization).toBeUndefined();
        return new Response('Not Found', { status: 404 });
      }
      if (input.startsWith('https://api.github.com/repos/org/private/git/blobs/')) {
        if (headers.Authorization !== 'Bearer ghp_private') {
          return new Response('Not Found', { status: 404 });
        }
        const sha = input.split('/').at(-1)!;
        const idx = candidates.findIndex((c) => c.blobSha === sha);
        return blobOf(`---\nname: skill-${idx}\ndescription: Desc ${idx}\n---\n`);
      }
      throw new Error(`Unexpected request: ${input}`);
    });

    const results = await fetchTreeSkillFrontmatters('org/private', 'main', candidates, {
      getToken: () => 'ghp_private',
      host: 'github.com',
    });

    expect(results).toHaveLength(candidates.length);
    for (let i = 0; i < MAX_TREE_SKILL_API_FALLBACKS; i++) {
      expect(results[i]).toEqual({ name: `skill-${i}`, metadata: undefined });
    }
    for (let i = MAX_TREE_SKILL_API_FALLBACKS; i < candidates.length; i++) {
      expect(results[i]).toBeNull();
    }

    const rawCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).startsWith('https://raw.githubusercontent.com/')
    );
    const unauthApiCalls = fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).startsWith('https://api.github.com/') &&
        !((init as RequestInit | undefined)?.headers as Record<string, string> | undefined)
          ?.Authorization
    );
    const authedApiCalls = fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).startsWith('https://api.github.com/') &&
        ((init as RequestInit | undefined)?.headers as Record<string, string> | undefined)
          ?.Authorization === 'Bearer ghp_private'
    );
    expect(rawCalls).toHaveLength(1);
    expect(unauthApiCalls).toHaveLength(1);
    expect(authedApiCalls).toHaveLength(MAX_TREE_SKILL_API_FALLBACKS);
  });

  it('reads any tree file at its blob SHA, using the blob API when the raw copy is stale', async () => {
    const current = '{"name":"demo"}';
    const sha = gitBlobHash(current);
    let raw = current;
    fetchMock.mockImplementation(async (input: string) =>
      input.startsWith('https://raw.githubusercontent.com/') ? new Response(raw) : blobOf(current)
    );
    const read = () => fetchTreeFile('org/repo', 'main', { path: 'a/plugin.json', blobSha: sha });

    expect(await read()).toBe(current);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    raw = '{"name":"old"}';
    expect(await read()).toBe(current);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `https://api.github.com/repos/org/repo/git/blobs/${sha}`
    );
  });

  it('stops immediately on 404 without working auth or rate limit instead of spawning N gh api calls', async () => {
    const candidates = Array.from({ length: 6 }, (_, i) => ({
      path: `skills/s${i}/SKILL.md`,
      blobSha: i.toString(16).padStart(40, 'b'),
    }));

    // Case 1: 404 with no token and failing gh CLI (non-ENOENT) -> only 1 gh call.
    fetchMock.mockImplementation(async () => new Response('Not Found', { status: 404 }));
    vi.mocked(execFile).mockImplementation(((_cmd, _args, _opts, cb) => {
      (cb as (err: Error | null) => void)(new Error('gh not logged in'));
    }) as typeof execFile);

    const noAuthResults = await fetchTreeSkillFrontmatters('org/private', 'main', candidates, {
      getToken: () => null,
      host: 'github.com',
    });
    expect(noAuthResults).toEqual(candidates.map(() => null));
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2); // 1 raw probe + 1 unauth API probe

    // Case 2: rate-limited (403 + X-RateLimit-Remaining: 0) -> stops immediately.
    fetchMock.mockReset();
    vi.mocked(execFile).mockReset();
    resetRepoTreeAuthState();
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('https://raw.githubusercontent.com/')) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response('rate limit', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
      });
    });
    vi.mocked(execFile).mockImplementation(((_cmd, _args, _opts, cb) => {
      (cb as (err: Error | null) => void)(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    }) as typeof execFile);

    const rateLimitedResults = await fetchTreeSkillFrontmatters('org/repo', 'main', candidates, {
      getToken: () => null,
      host: 'github.com',
    });
    expect(rateLimitedResults).toEqual(candidates.map(() => null));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('skips raw.githubusercontent.com on non-github.com GHE hosts and respects the API cap', async () => {
    const candidates = Array.from({ length: MAX_TREE_SKILL_API_FALLBACKS + 2 }, (_, i) => ({
      path: `skills/s${i}/SKILL.md`,
      blobSha: i.toString(16).padStart(40, 'd'),
    }));

    fetchMock.mockImplementation(async (input: string) => {
      expect(input).toMatch(
        /^https:\/\/ghe\.example\.com\/api\/v3\/repos\/org\/repo\/git\/blobs\//
      );
      const sha = input.split('/').at(-1)!;
      const idx = candidates.findIndex((c) => c.blobSha === sha);
      return blobOf(`---\nname: ghe-${idx}\ndescription: GHE ${idx}\n---\n`);
    });

    const results = await fetchTreeSkillFrontmatters('org/repo', 'main', candidates, {
      host: 'ghe.example.com',
    });

    expect(results.filter(Boolean)).toHaveLength(MAX_TREE_SKILL_API_FALLBACKS);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_TREE_SKILL_API_FALLBACKS);
  });
});
