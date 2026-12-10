/**
 * Tests for `fetchGitHubRepoInfo`, the lookup that gates install telemetry and
 * security audits on a repository being confirmed public.
 *
 * It must use the same lazy auth as `fetchRepoTree`: an IP-level rate limit
 * falls back to an explicit token or `gh api`, so a public repo is not reported
 * as "unknown" (null) just because the anonymous quota is spent.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';

vi.mock('node:child_process', async (importActual) => {
  const actual = await importActual<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn() };
});

import { fetchGitHubRepoInfo, isRepoPrivate } from '../src/sources/parser.ts';
import { resetRepoTreeAuthState } from '../src/sources/blob.ts';

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function rateLimitResponse(): Response {
  return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
    status: 403,
    headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '0' },
  });
}

function notFoundResponse(): Response {
  return new Response(JSON.stringify({ message: 'Not Found' }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
}

function mockGhApi(error: Error | null, body?: unknown): void {
  vi.mocked(execFile).mockImplementationOnce(((...args: unknown[]) => {
    const callback = args.at(-1) as (error: Error | null, stdout: string, stderr: string) => void;
    callback(error, body === undefined ? '' : JSON.stringify(body), '');
  }) as typeof execFile);
}

const PUBLIC_REPO = { private: false, full_name: 'owner/repo' };

describe('fetchGitHubRepoInfo', () => {
  beforeEach(() => {
    resetRepoTreeAuthState();
    vi.mocked(execFile).mockReset();
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GH_TOKEN', '');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('returns the canonical name GitHub reports, without credentials', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_unused');
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ private: false, full_name: 'new-owner/new-repo' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchGitHubRepoInfo('old-owner', 'old-repo')).resolves.toEqual({
      private: false,
      fullName: 'new-owner/new-repo',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.github.com/repos/old-owner/old-repo');
    expect((init as RequestInit).headers).not.toHaveProperty('Authorization');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('ignores a malformed full_name', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(okResponse({ private: true, full_name: '../x' }))
    );
    await expect(fetchGitHubRepoInfo('old-owner', 'old-repo')).resolves.toEqual({
      private: true,
      fullName: null,
    });
  });

  it('retries with GITHUB_TOKEN when the anonymous request is rate-limited', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rateLimitResponse())
      .mockResolvedValueOnce(okResponse(PUBLIC_REPO));
    vi.stubGlobal('fetch', fetchMock);

    await expect(isRepoPrivate('owner', 'repo')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1]!;
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer ghp_test' });
  });

  it('falls back to `gh api` when rate-limited and no token is set', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(rateLimitResponse()));
    mockGhApi(null, PUBLIC_REPO);

    await expect(isRepoPrivate('owner', 'repo')).resolves.toBe(false);
    expect(execFile).toHaveBeenCalledWith(
      'gh',
      ['api', 'repos/owner/repo', '--method', 'GET', '--hostname', 'github.com'],
      expect.any(Object),
      expect.any(Function)
    );
  });

  it('reports a private repo that only an authenticated request can see', async () => {
    vi.stubEnv('GH_TOKEN', 'gho_test');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(notFoundResponse())
        .mockResolvedValueOnce(okResponse({ private: true, full_name: 'owner/secret' }))
    );

    await expect(isRepoPrivate('owner', 'secret')).resolves.toBe(true);
  });

  it('returns null when the repo is not visible with any credentials', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(notFoundResponse()));
    mockGhApi(new Error('gh: Not Found (HTTP 404)'));
    mockGhApi(new Error('gh: Not Found (HTTP 404)'));

    await expect(fetchGitHubRepoInfo('owner', 'missing')).resolves.toBeNull();
    await expect(isRepoPrivate('owner', 'missing')).resolves.toBeNull();
  });

  it.each([
    ['rate-limited with no fallback', rateLimitResponse()],
    ['a server error', new Response('', { status: 502 })],
    ['a network error', new TypeError('fetch failed')],
  ])('reports unknown privacy when GitHub gives %s', async (_, outcome) => {
    const fetchMock = vi.fn();
    if (outcome instanceof Error) fetchMock.mockRejectedValue(outcome);
    else fetchMock.mockResolvedValue(outcome);
    vi.stubGlobal('fetch', fetchMock);
    mockGhApi(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }));

    await expect(fetchGitHubRepoInfo('owner', 'repo')).resolves.toEqual({
      private: null,
      fullName: null,
    });
    await expect(isRepoPrivate('owner', 'repo')).resolves.toBeNull();
  });

  it('rejects an invalid owner/repo without any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchGitHubRepoInfo('bad owner', 'repo')).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
