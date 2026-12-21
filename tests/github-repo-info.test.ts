/**
 * Tests for `fetchGitHubRepoInfo`, the lookup that gates install telemetry and
 * security audits on a repository being confirmed public.
 *
 * It must use the same lazy auth as `fetchRepoTree`: an IP-level rate limit
 * falls back to an explicit token or `gh api`, so a public repo is not reported
 * as "unknown" (null) just because the anonymous quota is spent.
 */

import { execFile } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importActual) => {
  const actual = await importActual<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn() };
});

import { resetRepoTreeAuthState } from '../src/sources/blob.ts';
import { fetchGitHubRepoInfo, isRepoPrivate } from '../src/sources/parser.ts';

function rateLimitResponse(): Response {
  return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
    status: 403,
    headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '0' },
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
});
