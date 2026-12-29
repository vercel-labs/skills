import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitConfig } from '../api/types.ts';
import { checkCommitPolicy, commitPolicy } from './commit-policy.ts';
import { getHeadMetadata } from '../sources/git.ts';
import { diagnostics, withWarnings } from '../diagnostics.ts';

vi.mock('../sources/git.ts', async (original) => ({
  ...(await original<typeof import('../sources/git.ts')>()),
  getHeadMetadata: vi.fn(),
}));

describe('Git commit policy', () => {
  const sha = 'a'.repeat(40);
  const now = Date.parse('2026-12-20T00:00:00Z');
  const cutoff = now - 60_000;
  const fetchMock = vi.fn();
  const check = (git: GitConfig = { minimumAge: 1 }) =>
    checkCommitPolicy('/repo', 'git@github.com:owner/repo.git', commitPolicy(git)!);
  const respond = (verified: boolean, time: number | null, id = sha) =>
    fetchMock.mockResolvedValueOnce(
      Response.json({
        sha: id,
        verification: {
          verified,
          verified_at: time === null ? null : new Date(time).toISOString(),
        },
      })
    );

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.mocked(getHeadMetadata).mockResolvedValue({ sha, time: cutoff });
    vi.stubGlobal('fetch', fetchMock.mockReset());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('checks both clocks against the inclusive cutoff for the exact checkout', async () => {
    respond(true, cutoff);
    await check();
    expect(fetchMock.mock.calls[0]![0]).toBe(
      `https://api.github.com/repos/owner/repo/git/commits/${sha}`
    );
    respond(true, cutoff + 1000);
    await expect(check()).rejects.toThrow(/2026-12-20T00:00:01/);
    vi.mocked(getHeadMetadata).mockResolvedValueOnce({ sha, time: cutoff + 1000 });
    respond(true, cutoff);
    await expect(check()).rejects.toThrow(/2026-12-20T00:00:01/);
  });

  it('requires a signature even without an age when requested', async () => {
    expect(commitPolicy({ minimumAge: 0 })).toBeUndefined();
    respond(false, null);
    await expect(check({ verifiedOnly: true })).rejects.toMatchObject({
      message: `GitHub has not verified the signature on ${sha.slice(0, 12)}.`,
    });
    respond(true, null);
    await check({ verifiedOnly: true });
  });

  it('never falls back to the committer date when verification is required', async () => {
    respond(false, null);
    await expect(check()).rejects.toThrow(/git.minimumAge enables git.verifiedOnly/);
    respond(true, null);
    await expect(check()).rejects.toThrow(/verification data/);
    respond(true, cutoff, 'b'.repeat(40));
    await expect(check()).rejects.toThrow(/verification data/);
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(check()).rejects.toThrow(/verification data/);
    vi.mocked(getHeadMetadata).mockResolvedValueOnce(null);
    await expect(check()).rejects.toThrow(/could not read/i);
  });

  it('only uses the committer clock with an explicit opt-out and warns', async () => {
    const warning = vi.fn();
    await withWarnings(warning, () => check({ minimumAge: 1, verifiedOnly: false }));
    expect(diagnostics.SKILLS_UNVERIFIED_COMMIT_AGE.is(warning.mock.calls[0]![0])).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
