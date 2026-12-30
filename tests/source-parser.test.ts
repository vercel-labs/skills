/**
 * Unit tests for sources/parser.ts
 *
 * These tests verify the URL parsing logic - they don't make network requests
 * or clone repositories; the one test that runs git uses a local repository.
 * They ensure that given a URL string, the parser correctly extracts type, url,
 * ref (branch), and subpath.
 */

import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { platform, tmpdir } from 'os';
import { join, resolve } from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  hasGitHubRootFragmentRef,
  mayHaveUnencodedRefSlash,
  parseSource,
  pickTreeRef,
  resolveTreeRef,
} from '../src/sources/parser.ts';

const isWindows = platform() === 'win32';

describe('parseSource', () => {
  // GitHub and GitLab web URLs share one parser: the query, fragment, empty
  // segments, and a trailing slash never reach the ref or subpath.
  describe('GitHub and GitLab web URL edge cases', () => {
    it.each([
      [
        'https://github.com/owner/repo/tree/main/skills/foo?plain=1',
        {
          type: 'github',
          url: 'https://github.com/owner/repo.git',
          ref: 'main',
          subpath: 'skills/foo',
        },
      ],
      [
        'https://github.com/owner/repo/tree/main/',
        { type: 'github', url: 'https://github.com/owner/repo.git', ref: 'main' },
      ],
      [
        'https://github.com/owner/repo.git/tree/main/skills//foo/',
        {
          type: 'github',
          url: 'https://github.com/owner/repo.git',
          ref: 'main',
          subpath: 'skills/foo',
        },
      ],
      [
        'https://github.com/owner/repo/tree/feature%2Fx/my%20skill',
        {
          type: 'github',
          url: 'https://github.com/owner/repo.git',
          ref: 'feature/x',
          subpath: 'my skill',
        },
      ],
      [
        'https://github.com/owner/repo/tree/main/skills#@review',
        {
          type: 'github',
          url: 'https://github.com/owner/repo.git',
          ref: 'main',
          subpath: 'skills',
          skillFilter: 'review',
        },
      ],
      [
        'https://gitlab.com/group/sub/repo/-/blob/main/skills/foo/SKILL.md',
        { type: 'gitlab', url: 'https://gitlab.com/group/sub/repo.git' },
      ],
      [
        'https://gitlab.com/group/repo/-/merge_requests?scope=all',
        { type: 'gitlab', url: 'https://gitlab.com/group/repo.git' },
      ],
      [
        'https://gitlab.com/group/repo/-/tree/main/my%20skill?ref_type=heads#@review',
        {
          type: 'gitlab',
          url: 'https://gitlab.com/group/repo.git',
          ref: 'main',
          subpath: 'my skill',
          skillFilter: 'review',
        },
      ],
      [
        'https://x-access-token:SECRET@github.com/owner/repo/tree/main/skills',
        {
          type: 'github',
          url: 'https://github.com/owner/repo.git',
          ref: 'main',
          subpath: 'skills',
        },
      ],
      [
        'https://oauth2:SECRET@gitlab.com/group/repo',
        { type: 'gitlab', url: 'https://gitlab.com/group/repo.git' },
      ],
      [
        'https://user:token@git.corp.com:8443/group/repo.git/-/tree/main/skills/',
        {
          type: 'gitlab',
          url: 'https://user:token@git.corp.com:8443/group/repo.git',
          ref: 'main',
          subpath: 'skills',
        },
      ],
    ])('%s', (url, expected) => {
      expect(parseSource(url)).toEqual(expected);
    });
  });

  describe('scp-style SSH sources', () => {
    it('#fragment is a git ref for any SSH user, not only git@', () => {
      expect(parseSource('org-123@github.com:owner/repo.git#v1')).toEqual({
        type: 'git',
        url: 'org-123@github.com:owner/repo.git',
        ref: 'v1',
      });
      expect(parseSource('deploy@git.example.com:team/skills#v1@review')).toEqual({
        type: 'git',
        url: 'deploy@git.example.com:team/skills',
        ref: 'v1',
        skillFilter: 'review',
      });
    });
  });

  describe('Azure Repos URL tests', () => {
    it('Azure DevOps Services web URL with path and branch query', () => {
      const result = parseSource(
        'https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills?path=/skills/web-design&version=GBmain'
      );
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills');
      expect(result.ref).toBe('main');
      expect(result.subpath).toBe('skills/web-design');
    });

    it('#fragment is a git ref on Azure Repos URLs', () => {
      const result = parseSource(
        'https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills#release-2026'
      );
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills');
      expect(result.ref).toBe('release-2026');
    });
  });

  describe('Generic URL tests', () => {
    it.each([
      'https://raw.githubusercontent.com/acme/skills/main/SKILL.md',
      'https://github.com/acme/skills/releases/download/v1/skills.tgz',
      'https://www.github.com/acme/skills/releases/download/v1/skills.tgz',
      'https://github.com/acme/skills/archive/refs/heads/main.zip',
      'https://gitlab.com/acme/skills/-/archive/main/skills-main.tar.gz',
      'https://www.gitlab.com/acme/skills/-/archive/main/skills-main.tar.gz',
    ])('parses hosted artifact URL as a direct download: %s', (url) => {
      const result = parseSource(url);
      expect(result.type).toBe('download');
      expect(result.url).toBe(url);
    });

    // #2079: a proxy or mirror host must never be rewritten to github.com/gitlab.com.
    it.each([
      [
        'https://gh-proxy.org/github.com/giikin/skills',
        { type: 'git', url: 'https://gh-proxy.org/github.com/giikin/skills.git' },
      ],
      [
        'https://gh-proxy.org/github.com/giikin/skills.git',
        { type: 'git', url: 'https://gh-proxy.org/github.com/giikin/skills.git' },
      ],
      [
        'https://gh-proxy.org/https://github.com/giikin/skills/',
        { type: 'git', url: 'https://gh-proxy.org/https://github.com/giikin/skills.git' },
      ],
      [
        'https://gh-proxy.org/github.com/owner/repo/tree/main/skills/my-skill',
        {
          type: 'git',
          url: 'https://gh-proxy.org/github.com/owner/repo.git',
          ref: 'main',
          subpath: 'skills/my-skill',
        },
      ],
      [
        'https://gh-proxy.org/github.com/owner/repo#v1.0.0@my-skill',
        {
          type: 'git',
          url: 'https://gh-proxy.org/github.com/owner/repo.git',
          ref: 'v1.0.0',
          skillFilter: 'my-skill',
        },
      ],
      [
        'https://mirror.example.com:8443/gitlab.com/group/sub/repo.git',
        { type: 'git', url: 'https://mirror.example.com:8443/gitlab.com/group/sub/repo.git' },
      ],
    ])('keeps the proxy host for mirrored repo URL %s', (url, expected) => {
      expect(parseSource(url)).toEqual(expected);
    });
  });

  describe('GitHub shorthand tests', () => {
    it.each(['owner/repo', 'github:owner/repo', 'owner/repo/skills/foo', 'owner/repo@my-skill'])(
      'accepts an existing .git suffix in %s',
      (source) => {
        expect(parseSource(source.replace('repo', 'repo.git'))).toEqual(parseSource(source));
      }
    );

    it('GitHub shorthand - owner/repo#branch@skill', () => {
      const result = parseSource('owner/repo#my-branch@my-skill');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBe('my-branch');
      expect(result.skillFilter).toBe('my-skill');
    });
  });

  describe('fragment skill filters', () => {
    it.each([
      ['owner/repo/', undefined],
      ['github:owner/repo.git/', undefined],
      ['https://www.github.com/owner/repo', undefined],
      ['https://www.gitlab.com/group/subgroup/repo', undefined],
      ['https://github.com/owner/repo', undefined],
      ['https://gitlab.com/group/subgroup/repo', undefined],
      ['https://gitlab.example.com/group/repo/-/tree/main', undefined],
      ['https://gitlab.example.com/group/repo/-/tree/main/skills', 'skills'],
      ['https://git.example.com/owner/repo.git', undefined],
      ['ssh://git@example.com:2222/owner/repo', undefined],
      ['ssh://git@example.com/owner/repo.git', undefined],
      ['git@example.com:owner/repo.git', undefined],
      ['git@github.com:owner/repo/tree/main', undefined],
      ['git@github.com:owner/repo/tree/main/skills', 'skills'],
    ])('preserves the selected skill for %s', (source, subpath) => {
      const result = parseSource(`${source}#main@my%20skill`);
      expect(result.ref).toBe('main');
      expect(result.skillFilter).toBe('my skill');
      expect(result.subpath).toBe(subpath);
      expect(result.url).not.toContain('#');
    });
  });

  describe('Local path tests', () => {
    it.runIf(isWindows).each(['.\\my skills', '..\\my skills'])(
      'resolves Windows relative path %s against the supplied cwd',
      (input) => {
        const cwd = 'C:\\work\\project';
        expect(parseSource(input, { cwd })).toMatchObject({
          type: 'local',
          localPath: resolve(cwd, input),
        });
      }
    );
  });

  describe('Git URL fallback tests', () => {
    it.each([
      ['main/', undefined],
      ['main/skills/', 'skills'],
    ])('ignores a trailing slash in an SSH tree path %s', (path, subpath) => {
      const source = parseSource(`git@github.com:owner/repo/tree/${path}`);
      expect(source.url).toBe('git@github.com:owner/repo.git');
      expect(source.ref).toBe('main');
      expect(source.subpath).toBe(subpath);
    });

    it('decodes the SSH tree ref and subpath after splitting them', () => {
      expect(
        parseSource('git@github.com:owner/repo.git/tree/feature%2Fx/my%20skill#@review')
      ).toEqual({
        type: 'git',
        url: 'git@github.com:owner/repo.git',
        ref: 'feature/x',
        subpath: 'my skill',
        skillFilter: 'review',
      });
    });

    it('Git URL - SSH format with /tree/ rejects path traversal', () => {
      expect(() => parseSource('git@github.com:owner/repo/tree/main/../../etc')).toThrow(
        /Unsafe subpath/
      );
    });
  });
});

describe('tree URLs whose ref contains slashes', () => {
  const names = new Set(['bugfix', 'bugfix/ABC-123-some-fix', 'our-lib/v1.2.3', 'release/1.0']);

  it('picks the longest branch or tag name at the start of the tree path', () => {
    expect(pickTreeRef(['bugfix', 'ABC-123-some-fix', 'libs', 'skills'], names)).toEqual({
      ref: 'bugfix/ABC-123-some-fix',
      subpath: 'libs/skills',
    });
    expect(pickTreeRef(['bugfix', 'libs'], names)).toEqual({ ref: 'bugfix', subpath: 'libs' });
    expect(pickTreeRef(['our-lib', 'v1.2.3', 'libs', 'our-lib', 'skills'], names)).toEqual({
      ref: 'our-lib/v1.2.3',
      subpath: 'libs/our-lib/skills',
    });
    expect(pickTreeRef(['release', '1.0'], names)).toEqual({ ref: 'release/1.0' });
    expect(pickTreeRef(['missing', 'skills'], names)).toBeNull();
  });

  it('resolves the ref from the remote and keeps the first-segment guess when the remote cannot be read', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'skills-tree-ref-'));
    try {
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'commit.gpgsign=false',
            '-c',
            'user.name=test',
            '-c',
            'user.email=test@example.com',
            ...args,
          ],
          { cwd: repo, stdio: 'ignore' }
        );
      git('init', '-q', '-b', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'init');
      git('branch', 'bugfix/ABC-123-some-fix');

      const treeUrl =
        'https://gitlab.example.com/group/repo/-/tree/bugfix/ABC-123-some-fix/libs/skills';
      const source = parseSource(treeUrl);
      const missingUrl = join(repo, 'missing.git');
      expect(await resolveTreeRef(treeUrl, { ...source, url: repo })).toEqual({
        type: 'gitlab',
        url: repo,
        ref: 'bugfix/ABC-123-some-fix',
        subpath: 'libs/skills',
      });
      expect(await resolveTreeRef(treeUrl, { ...source, url: missingUrl })).toEqual({
        type: 'gitlab',
        url: missingUrl,
        ref: 'bugfix',
        subpath: 'ABC-123-some-fix/libs/skills',
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Prefix shorthand tests', () => {
  describe('github: prefix', () => {
    it('github:owner/repo#branch', () => {
      const result = parseSource('github:owner/repo#feature/install');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBe('feature/install');
    });
  });
});

describe('hasGitHubRootFragmentRef', () => {
  it('matches GitHub repository-root web URLs with a fragment ref and excludes clone or non-root URLs', () => {
    for (const url of [
      'https://github.com/owner/repo#readme',
      'https://github.com/owner/repo/#readme',
      'https://github.com/owner/repo?tab=readme-ov-file#agent-skills',
      'github.com/owner/repo#readme',
    ]) {
      expect(hasGitHubRootFragmentRef(url), url).toBe(true);
    }

    for (const url of [
      'https://github.com/owner/repo.git#foo',
      'github.com/owner/repo.git#foo',
      'https://github.com/owner/repo/tree/main/skills#readme',
      'https://github.com/owner/repo#@skill',
      'https://github.com/owner/repo#',
      'https://gitlab.com/owner/repo#readme',
      'owner/repo#readme',
      'git@github.com:owner/repo#readme',
    ]) {
      expect(hasGitHubRootFragmentRef(url), url).toBe(false);
    }
  });
});

describe('mayHaveUnencodedRefSlash', () => {
  it('matches web tree URLs with path segments after a ref without slashes', () => {
    for (const url of [
      'https://github.com/owner/repo/tree/feature/foo',
      'https://github.com/owner/repo/tree/feature/foo/skills/x#@review',
      'github.com/owner/repo/tree/feature/foo',
      'https://gitlab.com/group/subgroup/repo/-/tree/feature/foo/skills?ref_type=heads',
      'https://gitlab.example.com/group/repo/-/tree/feature/foo',
      'gitlab:group/repo/-/tree/feature/foo',
      'https://proxy.example.com/https://github.com/owner/repo/tree/feature/foo',
    ]) {
      expect(mayHaveUnencodedRefSlash(url), url).toBe(true);
    }
  });

  it('excludes encoded refs, refs without a path, commits, and refs from outside the tree path', () => {
    for (const url of [
      'https://github.com/owner/repo/tree/feature%2Ffoo/skills',
      'https://github.com/owner/repo/tree/feature',
      'https://github.com/owner/repo/tree/feature/',
      `https://github.com/owner/repo/tree/${'a'.repeat(40)}/skills`,
      'https://github.com/owner/repo#feature',
      'owner/repo/tree/feature/foo#feature',
      'https://dev.azure.com/org/project/_git/repo?path=/tree/feature&version=GBfeature',
      'git@github.com:owner/repo/tree/feature/foo',
      './tree/feature/foo',
    ]) {
      expect(mayHaveUnencodedRefSlash(url), url).toBe(false);
    }
  });

  it('matches tree URLs on the configured GitHub Enterprise host', () => {
    vi.stubEnv('GH_HOST', 'github.example.com');
    try {
      expect(
        mayHaveUnencodedRefSlash('https://github.example.com/owner/repo/tree/feature/foo')
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
