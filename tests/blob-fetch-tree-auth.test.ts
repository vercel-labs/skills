/**
 * Tests for the lazy auth fallback in `fetchRepoTree`.
 *
 * The key behavior under test: authentication is attempted only after GitHub
 * returns a rate limit or an anonymous private-repository response. Explicit
 * tokens stay out of requests that do not need authentication, and stored
 * GitHub CLI credentials are used through `gh api` without being exported.
 */

import { execFile } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importActual) => {
  const actual = await importActual<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn() };
});

import {
  fetchRepoTree,
  fetchTreeCommit,
  fetchTreeSkillFrontmatter,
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
