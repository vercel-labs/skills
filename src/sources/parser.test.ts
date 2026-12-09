import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  fetchGitHubRepoInfo,
  isRepoPrivate,
  lookupGitHubRepo,
  parseSource,
  withGitHubRepoInfoCache,
} from './parser.js';
import { resetRepoTreeAuthState } from './blob.ts';

describe('source-parser', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('prefix shorthand fragments', () => {
    it.each([
      '#release%40v1@review',
      '#release%2540v1@review',
      '#main@code%40review',
      '#main@code%2520review',
      '#@review',
      '#feature/install@review',
    ])('preserves the parsed ref and selector when adding github: to %s', (fragment) => {
      expect(parseSource(`github:owner/repo${fragment}`)).toEqual(
        parseSource(`owner/repo${fragment}`)
      );
    });

    it.each(['#release%40v1', '#release%2540v1', '#feature/install'])(
      'preserves the parsed ref when adding gitlab: to %s',
      (fragment) => {
        expect(parseSource(`gitlab:owner/repo${fragment}`)).toEqual(
          parseSource(`https://gitlab.com/owner/repo${fragment}`)
        );
      }
    );
  });

  describe('GitLab Custom Domains & Subgroups', () => {
    it('parses custom gitlab domain with deep subgroup paths', () => {
      const result = parseSource('https://git.corp.com/group/subgroup/project/-/tree/main/src');
      expect(result).toEqual({
        type: 'gitlab',
        url: 'https://git.corp.com/group/subgroup/project.git',
        ref: 'main',
        subpath: 'src',
      });
    });

    it('parses gitlab tree with branch but no path', () => {
      const result = parseSource('https://gitlab.example.com/org/repo/-/tree/v1.0');
      expect(result).toEqual({
        type: 'gitlab',
        url: 'https://gitlab.example.com/org/repo.git',
        ref: 'v1.0',
      });
    });

    it('parses custom gitlab domain with port number', () => {
      const result = parseSource('https://git.corp.com:8443/group/repo/-/tree/main');
      expect(result).toMatchObject({
        type: 'gitlab',
        url: 'https://git.corp.com:8443/group/repo.git',
        ref: 'main',
      });
    });

    it('parses http protocol (non-ssl)', () => {
      const result = parseSource('http://git.local/group/repo/-/tree/dev');
      expect(result).toMatchObject({
        type: 'gitlab',
        url: 'http://git.local/group/repo.git',
      });
    });

    it('parses personal project path (~user)', () => {
      const result = parseSource('https://gitlab.com/~user/project/-/tree/main');
      expect(result).toMatchObject({
        type: 'gitlab',
        url: 'https://gitlab.com/~user/project.git',
      });
    });
  });

  describe('Azure Repos', () => {
    it('does not treat Azure Repos HTTPS as well-known', () => {
      expect(parseSource('https://dev.azure.com/fabrikam/Fiber/_git/skills').type).toBe('git');
    });

    it('parses Azure DevOps Server with port and /tfs/', () => {
      const result = parseSource(
        'http://ado.example.com:8080/tfs/DefaultCollection/MyProject/_git/skills'
      );
      expect(result).toEqual({
        type: 'git',
        url: 'http://ado.example.com:8080/tfs/DefaultCollection/MyProject/_git/skills',
      });
    });
  });

  describe('Simplified Git Strategy', () => {
    it('treats custom domains with .git as generic git', () => {
      const result = parseSource('https://git.mycompany.com/my-group/my-repo.git');
      expect(result).toEqual({
        type: 'git',
        url: 'https://git.mycompany.com/my-group/my-repo.git',
      });
    });

    it('prevents false positives for generic URLs (falls through to well-known handling)', () => {
      const result = parseSource('https://google.com/search/result');
      expect(result.type).toBe('well-known');
      expect(result.url).toBe('https://google.com/search/result');
    });

    it('treats raw GitHub files as direct downloads', () => {
      const url = 'https://raw.githubusercontent.com/owner/repo/main/SKILL.md';
      expect(parseSource(url)).toEqual({ type: 'download', url });
    });

    it('retains official gitlab.com parsing for convenience', () => {
      const result = parseSource('https://gitlab.com/owner/repo');
      expect(result).toEqual({
        type: 'gitlab',
        url: 'https://gitlab.com/owner/repo.git',
      });
    });
  });

  describe('Existing GitHub Support', () => {
    it('parses github shorthand', () => {
      const result = parseSource('vercel-labs/agent-skills');
      expect(result).toEqual({
        type: 'github',
        url: 'https://github.com/vercel-labs/agent-skills.git',
        subpath: undefined,
      });
    });

    it('parses github full URL', () => {
      const result = parseSource('https://github.com/owner/repo/tree/main/path');
      expect(result).toEqual({
        type: 'github',
        url: 'https://github.com/owner/repo.git',
        ref: 'main',
        subpath: 'path',
      });
    });

    it('does not treat GitHub blob anchors as refs', () => {
      const result = parseSource('https://github.com/owner/repo/blob/main/README.md#L10');
      expect(result).toEqual({
        type: 'github',
        url: 'https://github.com/owner/repo.git',
      });
    });

    it('parses github shorthand with #branch', () => {
      const result = parseSource('vercel-labs/agent-skills#feature/install');
      expect(result).toEqual({
        type: 'github',
        url: 'https://github.com/vercel-labs/agent-skills.git',
        ref: 'feature/install',
        subpath: undefined,
      });
    });

    it('parses github shorthand with trailing slash', () => {
      const result = parseSource('vercel-labs/agent-skills/');
      expect(result).toEqual({
        type: 'github',
        url: 'https://github.com/vercel-labs/agent-skills.git',
        subpath: undefined,
      });
    });

    it('parses SSH git URL with #branch', () => {
      const result = parseSource('git@github.com:owner/repo.git#feature/install');
      expect(result).toEqual({
        type: 'git',
        url: 'git@github.com:owner/repo.git',
        ref: 'feature/install',
      });
    });

    it('uses GH_HOST for shorthand GitHub Enterprise sources', () => {
      vi.stubEnv('GH_HOST', 'github.example.com');

      expect(parseSource('acme/agent-skills')).toEqual({
        type: 'git',
        url: 'https://github.example.com/acme/agent-skills.git',
        subpath: undefined,
      });
    });

    it('uses GH_HOST for github: prefixed sources', () => {
      vi.stubEnv('GH_HOST', 'github.example.com');

      expect(parseSource('github:acme/agent-skills@review')).toEqual({
        type: 'git',
        url: 'https://github.example.com/acme/agent-skills.git',
        skillFilter: 'review',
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

    it('ignores the query and keeps .. for sanitizing in GitHub Enterprise tree URLs', () => {
      vi.stubEnv('GH_HOST', 'github.example.com');

      expect(
        parseSource('https://github.example.com/acme/agent-skills/tree/main/skills/review/?x=1')
      ).toEqual({
        type: 'git',
        url: 'https://github.example.com/acme/agent-skills.git',
        ref: 'main',
        subpath: 'skills/review',
      });
      expect(() =>
        parseSource('https://github.example.com/acme/agent-skills/tree/main/../../etc')
      ).toThrow(/Unsafe subpath/);
    });

    it('does not override explicit github.com URLs with GH_HOST', () => {
      vi.stubEnv('GH_HOST', 'github.example.com');

      expect(parseSource('https://github.com/owner/repo')).toEqual({
        type: 'github',
        url: 'https://github.com/owner/repo.git',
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

    it('bypasses cached visibility when fresh check is requested for telemetry', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ private: false, full_name: 'acme/repo' }))
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ private: true, full_name: 'acme/repo' }))
        );
      vi.stubGlobal('fetch', fetchMock);

      await withGitHubRepoInfoCache(async () => {
        expect(await isRepoPrivate('acme', 'repo')).toBe(false);
        expect(await isRepoPrivate('acme', 'repo', { fresh: true })).toBe(true);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not reuse cached visibility across separate operations', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ private: false, full_name: 'acme/repo' }))
        )
        .mockResolvedValueOnce(new Response('', { status: 404 }));
      vi.stubGlobal('fetch', fetchMock);

      expect(await withGitHubRepoInfoCache(() => isRepoPrivate('acme', 'repo'))).toBe(false);
      expect(await withGitHubRepoInfoCache(() => isRepoPrivate('acme', 'repo'))).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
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

  describe('Bare Domain Well-Known Discovery', () => {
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

    describe('with existing local targets', () => {
      let dir: string;

      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'skills-bare-domain-'));
      });

      afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      it('preserves an existing dotted directory, file, or <domain>.git repo', () => {
        mkdirSync(join(dir, 'example.com'));
        mkdirSync(join(dir, 'bare.example.com.git'));
        writeFileSync(join(dir, 'skills.bundle'), '');

        for (const input of ['example.com', 'bare.example.com', 'skills.bundle']) {
          expect(parseSource(input, { cwd: dir })).toEqual({
            type: 'git',
            url: input,
          });
        }
      });

      it('still routes explicit https:// and ./ when a same-named local directory exists', () => {
        mkdirSync(join(dir, 'example.com'));
        expect(parseSource('https://example.com', { cwd: dir })).toEqual({
          type: 'well-known',
          url: 'https://example.com',
        });
        expect(parseSource('./example.com', { cwd: dir })).toEqual({
          type: 'local',
          url: join(dir, 'example.com'),
          localPath: join(dir, 'example.com'),
        });
      });
    });
  });
});
