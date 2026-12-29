import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRepoTreeAuthState } from './blob.ts';
import {
  fetchGitHubRepoInfo,
  isRepoPrivate,
  lookupGitHubRepo,
  parseAddSource,
  parseSource,
  withGitHubRepoInfoCache,
} from './parser.js';

describe('source-parser', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('Existing GitHub Support', () => {
    it('preserves the pinned GitHub host when expanding prefixed shorthand', () => {
      vi.stubEnv('GH_HOST', 'github.example.com');

      const source = 'github:acme/agent-skills/skills/review#release%2Fv1';
      expect(parseSource(source).url).toBe('https://github.example.com/acme/agent-skills.git');
      expect(parseSource(source, { githubHost: 'github.com' })).toEqual({
        type: 'github',
        url: 'https://github.com/acme/agent-skills.git',
        ref: 'release/v1',
        subpath: 'skills/review',
      });
    });

    it('parses explicit GitHub Enterprise tree URLs', () => {
      vi.stubEnv('GH_HOST', 'github.example.com');

      expect(
        parseSource('https://github.example.com/acme/agent-skills/tree/main/skills/review')
      ).toEqual({
        type: 'git',
        url: 'https://github.example.com/acme/agent-skills.git',
        ref: 'main',
        subpath: 'skills/review',
      });
    });
  });

  describe('GitHub repo info memoization', () => {
    beforeEach(() => {
      resetRepoTreeAuthState();
      vi.stubEnv('GITHUB_TOKEN', '');
      vi.stubEnv('GH_TOKEN', '');
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it('deduplicates concurrent lookups across fetchGitHubRepoInfo, isRepoPrivate, and lookupGitHubRepo regardless of case', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ private: false, full_name: 'Owner/Repo' }))
        );
      vi.stubGlobal('fetch', fetchMock);

      const [info, isPrivate, lookedUp] = await Promise.all([
        fetchGitHubRepoInfo('Owner', 'Repo'),
        isRepoPrivate('owner', 'repo'),
        lookupGitHubRepo(parseSource('OWNER/REPO')),
      ]);

      expect(info).toEqual({ private: false, fullName: 'Owner/Repo' });
      expect(isPrivate).toBe(false);
      expect(lookedUp).toEqual({ private: false, fullName: 'Owner/Repo' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('memoizes sequential lookups within a single operation scope', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ private: false, full_name: 'acme/public' }))
        );
      vi.stubGlobal('fetch', fetchMock);

      await withGitHubRepoInfoCache(async () => {
        expect(await isRepoPrivate('acme', 'public')).toBe(false);
        expect(await fetchGitHubRepoInfo('ACME', 'PUBLIC')).toEqual({
          private: false,
          fullName: 'acme/public',
        });
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('evicts transient HTTP and network errors so subsequent calls can retry', async () => {
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ private: false, full_name: 'acme/public' }))
        );
      vi.stubGlobal('fetch', fetchMock);

      await withGitHubRepoInfoCache(async () => {
        expect(await isRepoPrivate('acme', 'public')).toBeNull();
        expect(await isRepoPrivate('acme', 'public')).toBeNull();
        expect(await isRepoPrivate('acme', 'public')).toBe(false);
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  it('keeps a trailing slash on a Git remote out of well-known discovery', () => {
    const url = 'https://git.example.com/team/tools.git';
    expect(parseAddSource(`${url}/#release@review`)).toEqual({
      type: 'git',
      url,
      ref: 'release',
      skillFilter: 'review',
    });
    const catalog = 'https://example.com/skills/?source=tools.git/';
    expect(parseSource(catalog)).toEqual({ type: 'well-known', url: catalog });
  });

  describe('Bare Domain Well-Known Discovery', () => {
    it('selects a skill from a bare domain just like its HTTPS URL', () => {
      expect(parseAddSource('skills.example.com:8443#@code%20review')).toEqual({
        type: 'well-known',
        url: 'https://skills.example.com:8443',
        skillFilter: 'code review',
      });
    });

    it.each([
      'openagreements.org',
      'skills.example.com',
      'skills.example.com:8443',
      'my-skills.example-host.com',
    ])('routes bare domain %s to well-known over https', (domain) => {
      expect(parseSource(domain)).toEqual({
        type: 'well-known',
        url: `https://${domain}`,
      });
    });

    it.each([
      'repo.git',
      'repo.GIT',
      'intranet',
      'github.com',
      'gitlab.com',
      'raw.githubusercontent.com',
      'example.com:99999',
      '127.0.0.1',
      '1.2.3',
    ])('leaves %s to the git fallback', (input) => {
      expect(parseSource(input)).toEqual({
        type: 'git',
        url: input,
      });
    });
  });
});
