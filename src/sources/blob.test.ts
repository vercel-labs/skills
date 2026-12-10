import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchGiteaRepoTree } from './blob.ts';

describe('fetchGiteaRepoTree', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back from HEAD to main and filters submodule entries', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sha: 'a'.repeat(40),
            tree: [
              { path: 'skills', type: 'tree', sha: 'b'.repeat(40) },
              { path: 'skills/review/SKILL.md', type: 'blob', sha: 'c'.repeat(40) },
              { path: 'vendor/lib', type: 'commit', sha: 'd'.repeat(40) },
            ],
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const tree = await fetchGiteaRepoTree('https://gitea.example.com:3000', 'acme/skills');

    expect(tree?.branch).toBe('main');
    expect(tree?.tree.map((entry) => entry.path)).toEqual(['skills', 'skills/review/SKILL.md']);
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      'https://gitea.example.com:3000/api/v1/repos/acme/skills/git/trees/main?recursive=true'
    );
  });

  it('sends GITEA_TOKEN credentials and uses the requested ref only', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('not found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const tree = await fetchGiteaRepoTree(
      'https://codeberg.org',
      'acme/skills',
      'release-1',
      () => 'test-token'
    );

    expect(tree).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/git/trees/release-1?recursive=true');
    expect(fetchMock.mock.calls[0]![1]).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `Basic ${Buffer.from('test-token:').toString('base64')}`,
        }),
      })
    );
  });

  it('returns null for a malformed tree payload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ nope: true }), { status: 200 }))
    );

    await expect(
      fetchGiteaRepoTree('https://codeberg.org', 'acme/skills', 'main', () => null)
    ).resolves.toBeNull();
  });
});
