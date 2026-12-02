/**
 * Tests for the lazy auth fallback in `fetchRepoTree`.
 *
 * The key behavior under test: authentication is attempted only after GitHub
 * returns a rate limit or an anonymous private-repository response. Explicit
 * tokens stay out of requests that do not need authentication, and stored
 * GitHub CLI credentials are used through `gh api` without being exported.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { execFile } from 'node:child_process';

vi.mock('node:child_process', async (importActual) => {
  const actual = await importActual<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn() };
});

import {
  fetchRepoTree,
  fetchTreeCommit,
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

function permissionDeniedResponse(): Response {
  return new Response(JSON.stringify({ message: 'Not Found' }), {
    status: 403,
    headers: {
      'content-type': 'application/json',
      'x-ratelimit-remaining': '59',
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

  it('does not invoke the token resolver when the unauth request succeeds', async () => {
    fetchMock.mockResolvedValueOnce(okResponse(SAMPLE_TREE));
    const getToken = vi.fn(() => 'should-not-be-called');

    const result = await fetchRepoTree('vercel/skills', 'main', getToken);

    expect(result?.sha).toBe('deadbeef');
    expect(getToken).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCallInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((firstCallInit.headers as Record<string, string>)['Authorization']).toBeUndefined();
  });

  it('invokes the token resolver and retries with auth when rate-limited', async () => {
    fetchMock
      .mockResolvedValueOnce(rateLimitResponse())
      .mockResolvedValueOnce(okResponse(SAMPLE_TREE));
    const getToken = vi.fn(() => 'ghp_fake_token');

    const result = await fetchRepoTree('vercel/skills', 'main', getToken);

    expect(result?.sha).toBe('deadbeef');
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(execFile).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect((retryInit.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer ghp_fake_token'
    );
  });

  it('does not invoke the token resolver on a non-rate-limit 403', async () => {
    // A 403 for a private repo (permission denied) is not retryable.
    // The explicit-token fallback should not trigger.
    fetchMock
      .mockResolvedValueOnce(permissionDeniedResponse())
      .mockResolvedValueOnce(permissionDeniedResponse())
      .mockResolvedValueOnce(permissionDeniedResponse());
    const getToken = vi.fn(() => 'should-not-be-called');

    const result = await fetchRepoTree('private/repo', undefined, getToken);

    expect(result).toBeNull();
    expect(getToken).not.toHaveBeenCalled();
  });

  it('invokes the token resolver and retries with auth when a private repo 404s unauthenticated', async () => {
    // GitHub answers 404 (not 403) to anonymous requests for a private repo,
    // to avoid leaking its existence. The token must be tried on 404. See #1318.
    fetchMock
      .mockResolvedValueOnce(notFoundResponse())
      .mockResolvedValueOnce(okResponse(SAMPLE_TREE));
    const getToken = vi.fn(() => 'ghp_fake_token');

    const result = await fetchRepoTree('private/repo', 'master', getToken);

    expect(result?.sha).toBe('deadbeef');
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(execFile).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect((retryInit.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer ghp_fake_token'
    );
  });

  it('returns a private tree through GitHub CLI auth without exporting its credential', async () => {
    fetchMock.mockResolvedValueOnce(notFoundResponse());
    const getToken = vi.fn(() => null);
    mockGhApiSuccess(SAMPLE_TREE);

    const result = await fetchRepoTree('private/repo', 'main', getToken);

    expect(execFile).toHaveBeenCalledTimes(1);
    const [file, args] = vi.mocked(execFile).mock.calls[0]!;
    expect(file).toBe('gh');
    expect(args).toContain('api');
    expect(args).toContain('repos/private/repo/git/trees/main?recursive=1');
    expect(args).not.toContain('auth');
    expect(args).not.toContain('token');
    expect(result).toEqual({ ...SAMPLE_TREE, branch: 'main' });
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

  it('keeps an explicit github.com host and its token off GH_HOST', async () => {
    vi.stubEnv('GH_HOST', 'ghe.corp.internal');
    fetchMock
      .mockResolvedValueOnce(notFoundResponse())
      .mockResolvedValueOnce(okResponse(SAMPLE_TREE));

    const result = await fetchRepoTree('owner/repo', 'main', () => 'ghp_fake_token', 'github.com');

    expect(result?.sha).toBe('deadbeef');
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toHaveLength(2);
    for (const url of urls) expect(url.startsWith('https://api.github.com/')).toBe(true);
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

  it.each(['owner/repo/../other', '../etc/passwd', 'owner/..', 'owner repo'])(
    'rejects malformed owner/repo %j without a request',
    async (ownerRepo) => {
      const tree = { sha: 'a'.repeat(40), branch: 'main', tree: [] };

      expect(await fetchRepoTree(ownerRepo, 'main', () => 'ghp_fake_token')).toBeNull();
      expect(await fetchTreeCommit(ownerRepo, tree, () => 'ghp_fake_token')).toBeNull();
      expect(await tryBlobInstall(ownerRepo)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(execFile).not.toHaveBeenCalled();
    }
  );

  it('does not flip the session rate-limit flag on a private-repo 404', async () => {
    // A 404 is per-repo, not an IP-level rate limit, so a later source must
    // still attempt the unauthenticated request first.
    fetchMock
      .mockResolvedValueOnce(notFoundResponse()) // call 1: unauth → 404
      .mockResolvedValueOnce(okResponse(SAMPLE_TREE)) // call 1: auth retry → 200
      .mockResolvedValueOnce(okResponse({ ...SAMPLE_TREE, sha: 'public01' })); // call 2: unauth → 200
    const getToken = vi.fn(() => 'ghp_fake_token');

    const first = await fetchRepoTree('private/repo', 'master', getToken);
    const second = await fetchRepoTree('public/repo', 'main', getToken);

    expect(first?.sha).toBe('deadbeef');
    expect(second?.sha).toBe('public01');
    // call 1: unauth + auth = 2; call 2: unauth only = 1 → 3 total.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const secondCallFirstInit = fetchMock.mock.calls[2]?.[1] as RequestInit;
    expect(
      (secondCallFirstInit.headers as Record<string, string>)['Authorization']
    ).toBeUndefined();
    // The token is consulted only for the private repo, not the public one.
    expect(getToken).toHaveBeenCalledTimes(1);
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

  it('returns the branch tip whose tree is the fetched tree', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse([{ sha: COMMIT, commit: { tree: { sha: 'deadbeef' } } }])
    );

    expect(await fetchTreeCommit('vercel/skills', tree)).toBe(COMMIT);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.github.com/repos/vercel/skills/commits?per_page=1&sha=main'
    );
  });

  it('accepts the commit SHA the Trees API reports for a branch', async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse([{ sha: COMMIT, commit: { tree: { sha: 'root-tree' } } }])
    );

    expect(await fetchTreeCommit('vercel/skills', { ...tree, sha: COMMIT })).toBe(COMMIT);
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
