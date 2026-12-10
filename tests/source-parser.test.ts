/**
 * Unit tests for sources/parser.ts
 *
 * These tests verify the URL parsing logic - they don't make network requests
 * or clone repositories. They ensure that given a URL string, the parser
 * correctly extracts type, url, ref (branch), and subpath.
 */

import { describe, it, expect } from 'vitest';
import { platform } from 'os';
import { resolve } from 'path';
import { parseAddSource, parseSource, getOwnerRepo } from '../src/sources/parser.ts';

const isWindows = platform() === 'win32';

describe('parseSource', () => {
  describe('GitHub URL tests', () => {
    it('GitHub URL - basic repo', () => {
      const result = parseSource('https://github.com/owner/repo');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBeUndefined();
      expect(result.subpath).toBeUndefined();
    });

    it('GitHub URL - with .git suffix', () => {
      const result = parseSource('https://github.com/owner/repo.git');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
    });

    it('GitHub URL - with .git suffix and #branch', () => {
      const result = parseSource('https://github.com/owner/repo.git#feature/install');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBe('feature/install');
    });

    it('GitHub blob URL anchor is not treated as a ref', () => {
      const result = parseSource('https://github.com/owner/repo/blob/main/README.md#L10');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBeUndefined();
    });

    it('GitHub URL - tree with branch only', () => {
      const result = parseSource('https://github.com/owner/repo/tree/feature-branch');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBe('feature-branch');
      expect(result.subpath).toBeUndefined();
    });

    it('GitHub URL - tree with branch and path', () => {
      const result = parseSource('https://github.com/owner/repo/tree/main/skills/my-skill');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBe('main');
      expect(result.subpath).toBe('skills/my-skill');
    });

    // Note: Branch names with slashes (e.g., feature/my-feature) are ambiguous.
    // The parser treats the first segment as branch and rest as path.
    // This matches GitHub's URL structure behavior.
    it('GitHub URL - tree with slash in path (ambiguous branch)', () => {
      const result = parseSource('https://github.com/owner/repo/tree/feature/my-feature');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBe('feature');
      expect(result.subpath).toBe('my-feature');
    });
  });

  describe('GitLab URL tests', () => {
    it('GitLab URL - basic repo', () => {
      const result = parseSource('https://gitlab.com/owner/repo');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/owner/repo.git');
      expect(result.ref).toBeUndefined();
    });

    it('GitLab URL - tree with branch only', () => {
      const result = parseSource('https://gitlab.com/owner/repo/-/tree/develop');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/owner/repo.git');
      expect(result.ref).toBe('develop');
      expect(result.subpath).toBeUndefined();
    });

    it('GitLab URL - tree with branch and path', () => {
      const result = parseSource('https://gitlab.com/owner/repo/-/tree/main/src/skills');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/owner/repo.git');
      expect(result.ref).toBe('main');
      expect(result.subpath).toBe('src/skills');
    });

    it('GitLab URL - with .git suffix', () => {
      const result = parseSource('https://gitlab.com/owner/repo.git');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/owner/repo.git');
    });

    it('GitLab URL - subgroup (2 levels)', () => {
      const result = parseSource('https://gitlab.com/group/subgroup/repo');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/group/subgroup/repo.git');
      expect(result.ref).toBeUndefined();
    });

    it('GitLab URL - subgroup (3 levels)', () => {
      const result = parseSource('https://gitlab.com/coresofthq/ai/agent-skills');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/coresofthq/ai/agent-skills.git');
      expect(result.ref).toBeUndefined();
    });

    it('GitLab URL - deep subgroup with .git suffix', () => {
      const result = parseSource('https://gitlab.com/org/team/project/repo.git');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/org/team/project/repo.git');
    });

    it('GitLab URL - subgroup with tree/branch', () => {
      const result = parseSource('https://gitlab.com/group/subgroup/repo/-/tree/main');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/group/subgroup/repo.git');
      expect(result.ref).toBe('main');
      expect(result.subpath).toBeUndefined();
    });

    it('GitLab URL - subgroup with tree/branch/path', () => {
      const result = parseSource(
        'https://gitlab.com/group/subgroup/repo/-/tree/main/path/to/skill'
      );
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/group/subgroup/repo.git');
      expect(result.ref).toBe('main');
      expect(result.subpath).toBe('path/to/skill');
    });

    it('GitLab URL - trailing slash', () => {
      const result = parseSource('https://gitlab.com/group/subgroup/repo/');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/group/subgroup/repo.git');
    });

    // #2122: the GitLab UI adds ?ref_type=heads to every tree URL.
    it.each([
      [
        'https://gitlab.com/owner/repo/-/tree/develop?ref_type=heads',
        { type: 'gitlab', url: 'https://gitlab.com/owner/repo.git', ref: 'develop' },
      ],
      [
        'https://gitlab.com/owner/repo/-/tree/develop/?ref_type=heads',
        { type: 'gitlab', url: 'https://gitlab.com/owner/repo.git', ref: 'develop' },
      ],
      [
        'https://gitlab.com/owner/repo/-/tree/main/src/skills?ref_type=heads',
        {
          type: 'gitlab',
          url: 'https://gitlab.com/owner/repo.git',
          ref: 'main',
          subpath: 'src/skills',
        },
      ],
      [
        'https://gitlab.example.com/group/subgroup/repo/-/tree/v1.2.0/path/to/skill?ref_type=tags',
        {
          type: 'gitlab',
          url: 'https://gitlab.example.com/group/subgroup/repo.git',
          ref: 'v1.2.0',
          subpath: 'path/to/skill',
        },
      ],
    ])('GitLab URL - tree URL with a query: %s', (url, expected) => {
      expect(parseSource(url)).toEqual(expected);
    });
  });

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

    it.each([
      'https://github.com/owner/repo/tree/main/../../etc?x=1',
      'https://github.com/owner/repo/tree/main/%2e%2e/etc',
      'https://gitlab.com/owner/repo/-/tree/main/..%2F..%2Fetc',
      'https://git.corp.com/owner/repo/-/tree/main/a/../../etc',
    ])('rejects path traversal: %s', (url) => {
      expect(() => parseSource(url)).toThrow(/Unsafe subpath/);
    });
  });

  describe('Azure Repos URL tests', () => {
    it('Azure DevOps Services clone URL is git, not well-known', () => {
      const result = parseSource('https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills');
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills');
      expect(result.ref).toBeUndefined();
      expect(result.subpath).toBeUndefined();
    });

    it('Azure DevOps Services URL with .git suffix', () => {
      const result = parseSource('https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills.git');
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills');
    });

    it('Azure DevOps Services web URL with path and branch query', () => {
      const result = parseSource(
        'https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills?path=/skills/web-design&version=GBmain'
      );
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills');
      expect(result.ref).toBe('main');
      expect(result.subpath).toBe('skills/web-design');
    });

    it('visualstudio.com clone URL', () => {
      const result = parseSource('https://fabrikam.visualstudio.com/FabrikamFiber/_git/skills');
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://fabrikam.visualstudio.com/FabrikamFiber/_git/skills');
    });

    it('Azure DevOps Server collection/project/_git/repo', () => {
      const result = parseSource('https://ado.example.com/DefaultCollection/MyProject/_git/skills');
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://ado.example.com/DefaultCollection/MyProject/_git/skills');
    });

    it('Azure DevOps Server /tfs/ virtual directory', () => {
      const result = parseSource(
        'https://ado.example.com/tfs/DefaultCollection/MyProject/_git/skills'
      );
      expect(result.type).toBe('git');
      expect(result.url).toBe(
        'https://ado.example.com/tfs/DefaultCollection/MyProject/_git/skills'
      );
    });

    it('encoded spaces in organization and project', () => {
      const result = parseSource('https://dev.azure.com/My%20Org/My%20Project/_git/agent-skills');
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://dev.azure.com/My%20Org/My%20Project/_git/agent-skills');
    });

    it('version=GT is a tag ref; version=GC is not a cloneable ref', () => {
      expect(
        parseSource('https://dev.azure.com/fabrikam/Fiber/_git/skills?version=GTv1.2.0').ref
      ).toBe('v1.2.0');
      expect(
        parseSource(
          'https://dev.azure.com/fabrikam/Fiber/_git/skills?version=GC2c732a035bae9fb21e7823d37b2b9553e272f0c6'
        ).ref
      ).toBeUndefined();
    });

    it('#fragment is a git ref on Azure Repos URLs', () => {
      const result = parseSource(
        'https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills#release-2026'
      );
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://dev.azure.com/fabrikam/FabrikamFiber/_git/skills');
      expect(result.ref).toBe('release-2026');
    });

    it('trailing slash after repo name', () => {
      const result = parseSource('https://dev.azure.com/fabrikam/Fiber/_git/skills/');
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://dev.azure.com/fabrikam/Fiber/_git/skills');
    });
  });

  describe('Gitea and Forgejo URL tests', () => {
    it.each([
      [
        'https://codeberg.org/owner/repo#main@my%20skill',
        {
          type: 'git',
          url: 'https://codeberg.org/owner/repo.git',
          ref: 'main',
          skillFilter: 'my skill',
        },
      ],
      [
        'https://gitea.example.com:3000/owner/repo/src/branch/main/skills/my-skill?plain=1#other@review',
        {
          type: 'git',
          url: 'https://gitea.example.com:3000/owner/repo.git',
          ref: 'main',
          subpath: 'skills/my-skill',
          skillFilter: 'review',
        },
      ],
      [
        'gitea:codeberg.org/acme/skills/src/tag/release.git',
        {
          type: 'git',
          url: 'https://codeberg.org/acme/skills.git',
          ref: 'release.git',
        },
      ],
      [
        'https://codeberg.org/acme/skills/src/commit/0123456789012345678901234567890123456789/skills/review.git',
        {
          type: 'git',
          url: 'https://codeberg.org/acme/skills.git',
          ref: '0123456789012345678901234567890123456789',
          subpath: 'skills/review.git',
        },
      ],
      ['gitea:owner/repo', { type: 'git', url: 'https://gitea.com/owner/repo.git' }],
    ])('parses %s as generic git', (url, expected) => {
      expect(parseSource(url)).toEqual(expected);
    });

    it.each([
      [
        'https://gitea.example.com/scm/forge/src/branch/acme/skills.git#main@review',
        {
          type: 'git',
          url: 'https://gitea.example.com/scm/forge/src/branch/acme/skills.git',
          ref: 'main',
          skillFilter: 'review',
        },
      ],
      [
        'gitea:git.example.com/scm/forge/raw/acme/skills.git',
        { type: 'git', url: 'https://git.example.com/scm/forge/raw/acme/skills.git' },
      ],
    ])('preserves the complete proxy clone URL: %s', (url, expected) => {
      expect(parseSource(url)).toEqual(expected);
    });

    it.each([
      'https://gitea.example.com/forge/acme/skills/archive/feature/review.zip',
      'https://gitea.example.com/acme/skills/raw/tag/v1.0.0/SKILL.md#overview',
      'https://gitea.example.com/acme/skills/releases/latest/download/review.tgz',
    ])('downloads the requested Gitea artifact without changing its URL: %s', (url) => {
      expect(parseSource(url)).toEqual({ type: 'download', url });
      expect(parseAddSource(url)).toEqual({ type: 'download', url });
    });

    it('downloads a prefixed legacy raw URL with a slash ref and fragment', () => {
      const url = 'https://git.example.com/acme/skills/raw/feature/review/SKILL.md#overview';
      expect(parseSource(`gitea:${url}`)).toEqual({ type: 'download', url });
    });

    it('keeps an archive-like tree subpath in the repository', () => {
      expect(
        parseSource('https://codeberg.org/acme/skills/src/branch/main/skills/archive/v1.0.0.zip')
      ).toEqual({
        type: 'git',
        url: 'https://codeberg.org/acme/skills.git',
        ref: 'main',
        subpath: 'skills/archive/v1.0.0.zip',
      });
    });

    it('keeps a bare repo URL on an unknown host as well-known', () => {
      expect(parseSource('https://git.example.com/owner/repo')).toEqual({
        type: 'well-known',
        url: 'https://git.example.com/owner/repo',
      });
    });

    it.each([
      'https://codeberg.org/acme/skills/src/branch/main/../../../archive/v1.zip',
      'gitea:git.example.com/acme/skills/src/branch/main/%2e%2e/%2e%2e/archive/v1.zip',
    ])('rejects traversal instead of downloading an archive: %s', (url) => {
      expect(() => parseSource(url)).toThrow(/Unsafe subpath/);
    });

    it.each([
      'gitea:',
      'gitea:ftp://git.example.com/owner/repo',
      'gitea:git.example.com/owner/repo/src/branch',
    ])('rejects unsupported Gitea input instead of falling back to GitHub: %s', (input) => {
      expect(() => parseSource(input)).toThrow(/gitea: must be/);
    });
  });

  describe('Generic URL tests', () => {
    it('reads a nonempty #@ selector for well-known add URLs', () => {
      const url = 'https://registry.example.com/pack?version=1%2F2';
      const selected = url + '#@Friendly%20Skill';
      expect(parseAddSource(selected)).toEqual({
        type: 'well-known',
        url,
        skillFilter: 'Friendly Skill',
      });
      expect(parseSource(selected)).toEqual({ type: 'well-known', url: selected });
      for (const anchor of ['#overview', '#overview#@healthy']) {
        expect(parseAddSource(url + anchor)).toEqual({
          type: 'well-known',
          url: url + anchor,
        });
      }
      const artifact = 'https://codeload.github.com/acme/skills/tar.gz/main#@healthy';
      expect(parseAddSource(artifact)).toEqual({ type: 'download', url: artifact });
    });

    it.each([
      ['https://registry.example.com/repos.git/pack', 'healthy'],
      ['https://registry.example.com/pack', '*.git'],
    ])('classifies %s before reading its selector', (url, skillFilter) => {
      expect(parseAddSource(url + '#@' + skillFilter)).toEqual({
        type: 'well-known',
        url,
        skillFilter,
      });
    });

    it('generic HTTP URL is parsed as well-known with direct download fallback', () => {
      const result = parseSource('https://internal.example.com/download?id=123');
      expect(result.type).toBe('well-known');
      expect(result.url).toBe('https://internal.example.com/download?id=123');
    });

    it.each([
      'https://raw.githubusercontent.com/acme/skills/main/SKILL.md',
      'https://github.com/acme/skills/releases/download/v1/skills.tgz',
      'https://github.com/acme/skills/archive/refs/heads/main.zip',
      'https://gitlab.com/acme/skills/-/archive/main/skills-main.tar.gz',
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

    it.each([
      'https://github.com.example.com/owner/repo',
      'https://example.com/?next=github.com/owner/repo',
    ])('does not treat a non-GitHub host as GitHub: %s', (url) => {
      const result = parseSource(url);
      expect(result.type).not.toBe('github');
      expect(result.url).toBe(url);
    });

    it('treats a proxied archive URL as a download source, not a repo', () => {
      const url = 'https://gh-proxy.org/https://github.com/owner/repo/archive/main.zip';
      expect(parseSource(url)).toEqual({ type: 'well-known', url });
    });
  });

  describe('GitHub.com host matching', () => {
    it.each([
      ['https://GitHub.com/owner/repo', 'https://github.com/owner/repo.git'],
      ['https://www.github.com/owner/repo', 'https://github.com/owner/repo.git'],
      ['github.com/owner/repo', 'https://github.com/owner/repo.git'],
      ['https://github.com/owner/repo?tab=readme-ov-file', 'https://github.com/owner/repo.git'],
      ['https://github.com/owner/repo.git/', 'https://github.com/owner/repo.git'],
    ])('normalizes %s', (input, url) => {
      expect(parseSource(input)).toEqual({ type: 'github', url });
    });

    it('keeps the ref for a tree URL with a trailing slash or query', () => {
      expect(parseSource('https://github.com/owner/repo/tree/main/')).toEqual({
        type: 'github',
        url: 'https://github.com/owner/repo.git',
        ref: 'main',
      });
      expect(parseSource('https://github.com/owner/repo/tree/main/skills/x/?plain=1')).toEqual({
        type: 'github',
        url: 'https://github.com/owner/repo.git',
        ref: 'main',
        subpath: 'skills/x',
      });
    });

    it('does not treat a non-GitLab host as gitlab.com', () => {
      const url = 'https://notgitlab.com/group/repo';
      expect(parseSource(url).type).not.toBe('gitlab');
    });
  });

  describe('GitHub shorthand tests', () => {
    it('GitHub shorthand - owner/repo', () => {
      const result = parseSource('owner/repo');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBeUndefined();
      expect(result.subpath).toBeUndefined();
    });

    it('GitHub shorthand - owner/repo/path', () => {
      const result = parseSource('owner/repo/skills/my-skill');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.subpath).toBe('skills/my-skill');
    });

    it('GitHub shorthand - owner/repo/ trailing slash', () => {
      const result = parseSource('owner/repo/');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.subpath).toBeUndefined();
    });

    it('GitHub shorthand - owner/repo@skill (skill filter syntax)', () => {
      const result = parseSource('owner/repo@my-skill');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.skillFilter).toBe('my-skill');
      expect(result.subpath).toBeUndefined();
    });

    it('GitHub shorthand - owner/repo@skill with hyphenated skill name', () => {
      const result = parseSource('vercel-labs/agent-skills@find-skills');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/vercel-labs/agent-skills.git');
      expect(result.skillFilter).toBe('find-skills');
      expect(result.ref).toBeUndefined();
    });

    it('GitHub shorthand - owner/repo@v1.2.3 pins the release tag', () => {
      const result = parseSource('mattpocock/skills@v1.3.1');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/mattpocock/skills.git');
      expect(result.ref).toBe('v1.3.1');
      expect(result.skillFilter).toBeUndefined();
    });

    it('GitHub shorthand - owner/repo@tag keeps prerelease and build metadata', () => {
      const result = parseSource('owner/repo@v1.2.3-beta.1+build.5');
      expect(result.ref).toBe('v1.2.3-beta.1+build.5');
      expect(result.skillFilter).toBeUndefined();
    });

    it('GitHub shorthand - owner/repo@version pins tags without v or a patch part', () => {
      for (const tag of ['1.2.3', 'v1.2', '2026.10.1', '1.0.0-rc.1']) {
        const result = parseSource(`owner/repo@${tag}`);
        expect(result.ref).toBe(tag);
        expect(result.skillFilter).toBeUndefined();
      }
    });

    it('GitHub shorthand - owner/repo@<full sha> pins the commit', () => {
      const sha = 'd22f72308106ef62f558cbde16dacb1f21031ae3';
      const result = parseSource(`owner/repo@${sha}`);
      expect(result.ref).toBe(sha);
      expect(result.skillFilter).toBeUndefined();
    });

    it('GitHub shorthand - owner/repo@name does not treat skill-like names as pins', () => {
      for (const name of ['find-skills', 'v2', '2', 'v1.x', 'web-design-guidelines']) {
        const result = parseSource(`owner/repo@${name}`);
        expect(result.ref).toBeUndefined();
        expect(result.skillFilter).toBe(name);
      }
    });

    it('GitHub shorthand - owner/repo#branch', () => {
      const result = parseSource('owner/repo#my-branch');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBe('my-branch');
      expect(result.subpath).toBeUndefined();
    });

    it('GitHub shorthand - owner/repo/path#branch', () => {
      const result = parseSource('owner/repo/skills/my-skill#feature/skills');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBe('feature/skills');
      expect(result.subpath).toBe('skills/my-skill');
    });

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
      ['https://github.com/owner/repo', undefined],
      ['https://gitlab.com/group/subgroup/repo', undefined],
      ['https://gitlab.example.com/group/repo/-/tree/main', undefined],
      ['https://gitlab.example.com/group/repo/-/tree/main/skills', 'skills'],
      ['https://git.example.com/owner/repo.git', undefined],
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

    it.each([
      'https://github.com/owner/repo/tree/main#other@review',
      'https://gitlab.example.com/group/repo/-/tree/main#other@review',
      'git@github.com:owner/repo/tree/main#other@review',
    ])('keeps the tree URL ref when the fragment specifies another ref: %s', (source) => {
      const result = parseSource(source);
      expect(result.ref).toBe('main');
      expect(result.skillFilter).toBe('review');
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

    it('Local path - relative with ./', () => {
      const result = parseSource('./my-skills');
      expect(result.type).toBe('local');
      expect(result.localPath).toContain('my-skills');
    });

    it('Local path - relative with ../', () => {
      const result = parseSource('../other-skills');
      expect(result.type).toBe('local');
      expect(result.localPath).toContain('other-skills');
    });

    it('Local path - current directory', () => {
      const result = parseSource('.');
      expect(result.type).toBe('local');
      expect(result.localPath).toBeTruthy();
    });

    it('Local path - absolute path', () => {
      // Use platform-specific absolute path
      const testPath = isWindows ? 'C:\\Users\\test\\skills' : '/home/user/skills';
      const result = parseSource(testPath);
      expect(result.type).toBe('local');
      expect(result.localPath).toBe(testPath);
    });
  });

  describe('Git URL fallback tests', () => {
    it('Git URL - SSH format', () => {
      const result = parseSource('git@github.com:owner/repo.git');
      expect(result.type).toBe('git');
      expect(result.url).toBe('git@github.com:owner/repo.git');
    });

    it('Git URL - SSH format with #branch', () => {
      const result = parseSource('git@github.com:owner/repo.git#feature/install');
      expect(result.type).toBe('git');
      expect(result.url).toBe('git@github.com:owner/repo.git');
      expect(result.ref).toBe('feature/install');
    });

    it('Git URL - SSH format with /tree/branch', () => {
      const result = parseSource('git@github.com:owner/repo/tree/mybranch');
      expect(result.type).toBe('git');
      expect(result.url).toBe('git@github.com:owner/repo.git');
      expect(result.ref).toBe('mybranch');
      expect(result.subpath).toBeUndefined();
    });

    it('Git URL - SSH format with /tree/branch/path', () => {
      const result = parseSource('git@github.com:owner/repo/tree/mybranch/skills/foo');
      expect(result.type).toBe('git');
      expect(result.url).toBe('git@github.com:owner/repo.git');
      expect(result.ref).toBe('mybranch');
      expect(result.subpath).toBe('skills/foo');
    });

    it('Git URL - SSH format with .git and /tree/branch', () => {
      const result = parseSource('git@github.com:owner/repo.git/tree/mybranch');
      expect(result.type).toBe('git');
      expect(result.url).toBe('git@github.com:owner/repo.git');
      expect(result.ref).toBe('mybranch');
    });

    it('Git URL - SSH format with /tree/ on non-GitHub host is left as-is', () => {
      const result = parseSource('git@git.example.com:group/repo/tree/mybranch.git');
      expect(result.type).toBe('git');
      expect(result.url).toBe('git@git.example.com:group/repo/tree/mybranch.git');
      expect(result.ref).toBeUndefined();
    });

    it('Git URL - SSH format with /tree/ rejects path traversal', () => {
      expect(() => parseSource('git@github.com:owner/repo/tree/main/../../etc')).toThrow(
        /Unsafe subpath/
      );
    });

    it('Git URL - custom host', () => {
      const result = parseSource('https://git.example.com/owner/repo.git');
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://git.example.com/owner/repo.git');
    });

    it('Git URL - https format with #branch', () => {
      const result = parseSource('https://git.example.com/owner/repo.git#release-2026');
      expect(result.type).toBe('git');
      expect(result.url).toBe('https://git.example.com/owner/repo.git');
      expect(result.ref).toBe('release-2026');
    });

    it('Git URL - ssh scheme with #branch', () => {
      const result = parseSource('ssh://git@git.example.com:7999/owner/repo.git#release-2026');
      expect(result.type).toBe('git');
      expect(result.url).toBe('ssh://git@git.example.com:7999/owner/repo.git');
      expect(result.ref).toBe('release-2026');
    });
  });
});

describe('getOwnerRepo', () => {
  it('getOwnerRepo - GitHub URL', () => {
    const parsed = parseSource('https://github.com/owner/repo');
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - GitHub URL with .git', () => {
    const parsed = parseSource('https://github.com/owner/repo.git');
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - GitHub URL with tree/branch/path', () => {
    const parsed = parseSource('https://github.com/owner/repo/tree/main/skills/my-skill');
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - GitHub shorthand', () => {
    const parsed = parseSource('owner/repo');
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - GitHub shorthand with subpath', () => {
    const parsed = parseSource('owner/repo/skills/my-skill');
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - GitLab URL', () => {
    const parsed = parseSource('https://gitlab.com/owner/repo');
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - GitLab URL with tree', () => {
    const parsed = parseSource('https://gitlab.com/owner/repo/-/tree/main/skills');
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - GitLab URL with subgroup', () => {
    const parsed = parseSource('https://gitlab.com/coresofthq/ai/agent-skills');
    expect(getOwnerRepo(parsed)).toBe('coresofthq/ai/agent-skills');
  });

  it('getOwnerRepo - local path returns null', () => {
    const parsed = parseSource('./my-skills');
    expect(getOwnerRepo(parsed)).toBeNull();
  });

  it('getOwnerRepo - absolute local path returns null', () => {
    const parsed = parseSource('/home/user/skills');
    expect(getOwnerRepo(parsed)).toBeNull();
  });

  it('getOwnerRepo - custom git host extracts owner/repo', () => {
    const parsed = parseSource('https://git.example.com/owner/repo.git');
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - SSH format extracts owner/repo', () => {
    const parsed = parseSource('git@github.com:owner/repo.git');
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - private GitLab instance extracts owner/repo', () => {
    const parsed = parseSource('https://gitlab.company.com/team/repo');
    expect(getOwnerRepo(parsed)).toBe('team/repo');
  });

  it('getOwnerRepo - self-hosted git with .git suffix', () => {
    const parsed = parseSource('https://git.internal.io/myteam/skills.git');
    expect(getOwnerRepo(parsed)).toBe('myteam/skills');
  });

  it('getOwnerRepo - URL with query string', () => {
    const parsed = { type: 'git', url: 'https://git.example.com/owner/repo?ref=main' } as const;
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - URL with fragment', () => {
    const parsed = { type: 'git', url: 'https://git.example.com/owner/repo#readme' } as const;
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - URL with .git and query string', () => {
    const parsed = { type: 'git', url: 'https://git.example.com/owner/repo.git?ref=main' } as const;
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - GitLab subgroup (2 levels)', () => {
    const parsed = { type: 'git', url: 'https://gitlab.com/group/subgroup/repo' } as const;
    expect(getOwnerRepo(parsed)).toBe('group/subgroup/repo');
  });

  it('getOwnerRepo - GitLab subgroup (3 levels)', () => {
    const parsed = { type: 'git', url: 'https://gitlab.com/org/team/project/repo.git' } as const;
    expect(getOwnerRepo(parsed)).toBe('org/team/project/repo');
  });

  it('getOwnerRepo - GitLab subgroup with query string', () => {
    const parsed = { type: 'git', url: 'https://gitlab.com/group/subgroup/repo?ref=main' } as const;
    expect(getOwnerRepo(parsed)).toBe('group/subgroup/repo');
  });

  it('getOwnerRepo - self-hosted GitLab with subgroups', () => {
    const parsed = {
      type: 'git',
      url: 'https://gitlab.company.com/division/team/repo.git',
    } as const;
    expect(getOwnerRepo(parsed)).toBe('division/team/repo');
  });

  it('getOwnerRepo - SSH URL (GitHub)', () => {
    const parsed = { type: 'git', url: 'git@github.com:owner/repo.git' } as const;
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - SSH URL (GitLab)', () => {
    const parsed = { type: 'git', url: 'git@gitlab.com:owner/repo.git' } as const;
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - SSH URL with subgroups (GitLab)', () => {
    const parsed = {
      type: 'git',
      url: 'git@gitlab.com:group/subgroup/project/repo.git',
    } as const;
    expect(getOwnerRepo(parsed)).toBe('group/subgroup/project/repo');
  });

  it('getOwnerRepo - SSH URL without .git suffix', () => {
    const parsed = { type: 'git', url: 'git@github.com:owner/repo' } as const;
    expect(getOwnerRepo(parsed)).toBe('owner/repo');
  });

  it('getOwnerRepo - SSH URL (custom host)', () => {
    const parsed = { type: 'git', url: 'git@git.company.com:org/team/repo.git' } as const;
    expect(getOwnerRepo(parsed)).toBe('org/team/repo');
  });

  it('getOwnerRepo - SSH URL with scheme and port', () => {
    const parsed = {
      type: 'git',
      url: 'ssh://git@git.company.com:7999/org/team/repo.git',
    } as const;
    expect(getOwnerRepo(parsed)).toBe('org/team/repo');
  });

  it('getOwnerRepo - SSH URL without path (returns null)', () => {
    const parsed = { type: 'git', url: 'git@github.com:repo.git' } as const;
    expect(getOwnerRepo(parsed)).toBeNull();
  });
});

describe('Source aliases', () => {
  it('resolves coinbase/agentWallet to coinbase/agentic-wallet-skills', () => {
    const result = parseSource('coinbase/agentWallet');
    expect(result.type).toBe('github');
    expect(result.url).toBe('https://github.com/coinbase/agentic-wallet-skills.git');
  });

  it('resolves vercel-labs/vercel-skills to vercel-labs/agent-skills', () => {
    const result = parseSource('vercel-labs/vercel-skills');
    expect(result.type).toBe('github');
    expect(result.url).toBe('https://github.com/vercel-labs/agent-skills.git');
  });
});

describe('Prefix shorthand tests', () => {
  describe('github: prefix', () => {
    it('github:owner/repo - basic', () => {
      const result = parseSource('github:owner/repo');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.subpath).toBeUndefined();
    });

    it('github:owner/repo/subpath', () => {
      const result = parseSource('github:owner/repo/skills/my-skill');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.subpath).toBe('skills/my-skill');
    });

    it('github:owner/repo@skill-name', () => {
      const result = parseSource('github:owner/repo@my-skill');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.skillFilter).toBe('my-skill');
    });

    it('github:googleworkspace/cli', () => {
      const result = parseSource('github:googleworkspace/cli');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/googleworkspace/cli.git');
    });

    it('github:owner/repo#branch', () => {
      const result = parseSource('github:owner/repo#feature/install');
      expect(result.type).toBe('github');
      expect(result.url).toBe('https://github.com/owner/repo.git');
      expect(result.ref).toBe('feature/install');
    });
  });

  describe('gitlab: prefix', () => {
    it('gitlab:owner/repo - basic', () => {
      const result = parseSource('gitlab:owner/repo');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/owner/repo.git');
    });

    it('gitlab:group/subgroup/repo', () => {
      const result = parseSource('gitlab:group/subgroup/repo');
      expect(result.type).toBe('gitlab');
      expect(result.url).toBe('https://gitlab.com/group/subgroup/repo.git');
    });
  });
});
