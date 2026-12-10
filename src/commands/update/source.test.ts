import { describe, it, expect } from 'vitest';
import {
  buildLocalCloneSource,
  buildGitHubCompareUrl,
  buildLocalUpdateSource,
  buildUpdateInstallSource,
  formatSourceInput,
  matchesUpdateSource,
  lockedSubpathForUpdate,
  shouldUseFullDepthForUpdate,
} from './source.ts';

describe('update-source', () => {
  it('matches a public GitHub lock source by its shorthand or repository URL', () => {
    const entry = { source: 'Owner/Repo', sourceType: 'github' };
    expect(matchesUpdateSource(entry, 'owner/repo')).toBe(true);
    expect(matchesUpdateSource(entry, 'https://github.com/owner/repo.git')).toBe(true);
    expect(matchesUpdateSource(entry, 'https://github.com:443/owner/repo')).toBe(true);
    expect(matchesUpdateSource(entry, 'https://git.example.test/owner/repo.git')).toBe(false);
  });

  it('uses the full URL for legacy shorthand from another Git host', () => {
    const sourceUrl = 'https://gitlab.example.test/owner/repo.git';
    const entry = { source: 'owner/repo', sourceUrl, sourceType: 'git' };
    expect(matchesUpdateSource(entry, 'owner/repo')).toBe(false);
    expect(matchesUpdateSource(entry, sourceUrl)).toBe(true);
  });

  it('requires the host of a legacy GitLab subgroup', () => {
    const source = 'some_team/subgroup/repo';
    for (const host of ['gitlab.com', 'git.example.test']) {
      const sourceUrl = `https://${host}/${source}.git`;
      const entry = { source, sourceUrl, sourceType: 'gitlab' };
      expect(matchesUpdateSource(entry, source)).toBe(false);
      expect(matchesUpdateSource(entry, sourceUrl)).toBe(true);
    }
  });

  it.each([
    'git@github.com:Owner/Repo.git',
    'ssh://git@github.com/Owner/Repo.git',
    'ssh://git@ssh.github.com:443/Owner/Repo.git',
  ])('matches a GitHub SSH source across transports: %s', (url) => {
    const entry = { source: 'Owner/Repo', sourceUrl: url, sourceType: 'git' };
    expect(matchesUpdateSource(entry, 'owner/repo')).toBe(true);
    expect(matchesUpdateSource(entry, 'https://github.com/owner/repo')).toBe(true);
    expect(matchesUpdateSource({ source: 'owner/repo', sourceType: 'github' }, url)).toBe(true);
    expect(matchesUpdateSource(entry, 'git@gitlab.com:Owner/Repo.git')).toBe(false);
    expect(matchesUpdateSource(entry, 'ssh://git@ssh.github.com:22/Owner/Repo.git')).toBe(false);
  });

  it('matches the GitLab web URL used to install a skill', () => {
    const sourceUrl = 'https://gitlab.com/group/team/repo.git';
    const entry = { source: sourceUrl, sourceUrl, sourceType: 'gitlab' };
    expect(matchesUpdateSource(entry, 'https://gitlab.com/group/team/repo')).toBe(true);
    expect(matchesUpdateSource(entry, 'https://other.example/group/team/repo')).toBe(false);
    expect(matchesUpdateSource(entry, 'https://gitlab.com/group/team/repo/-/tree/other')).toBe(
      false
    );
  });

  describe('buildLocalCloneSource', () => {
    it('expands GitHub shorthand to a cloneable URL', () => {
      expect(buildLocalCloneSource({ source: 'owner/repo', sourceType: 'github' })).toBe(
        'https://github.com/owner/repo.git'
      );
    });

    it('preserves an explicit sourceUrl', () => {
      expect(
        buildLocalCloneSource({
          source: 'owner/repo',
          sourceUrl: 'https://github.com/owner/repo.git',
          sourceType: 'github',
        })
      ).toBe('https://github.com/owner/repo.git');
    });

    it('preserves non-GitHub clone URLs', () => {
      expect(
        buildLocalCloneSource({
          source: 'acme/skills',
          sourceUrl: 'https://gitlab.example.com/acme/skills.git',
          sourceType: 'git',
        })
      ).toBe('https://gitlab.example.com/acme/skills.git');
    });

    it('fails closed for a generic Git shorthand without sourceUrl', () => {
      expect(buildLocalCloneSource({ source: 'acme/skills', sourceType: 'git' })).toBeNull();
    });
  });

  describe('formatSourceInput', () => {
    it('appends ref fragment when provided', () => {
      expect(formatSourceInput('https://github.com/owner/repo.git', 'feature/install')).toBe(
        'https://github.com/owner/repo.git#feature/install'
      );
    });

    it('returns source unchanged when ref is missing', () => {
      expect(formatSourceInput('https://github.com/owner/repo.git')).toBe(
        'https://github.com/owner/repo.git'
      );
    });
  });

  describe('buildUpdateInstallSource', () => {
    it('builds root-level install source without trailing slash', () => {
      const result = buildUpdateInstallSource({
        source: 'owner/repo',
        sourceUrl: 'https://github.com/owner/repo.git',
        ref: 'feature/install',
        skillPath: 'SKILL.md',
      });
      expect(result).toBe('owner/repo#feature/install');
    });

    it('builds nested skill install source with ref', () => {
      const result = buildUpdateInstallSource({
        source: 'owner/repo',
        sourceUrl: 'https://github.com/owner/repo.git',
        sourceType: 'github',
        ref: 'feature/install',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('owner/repo/skills/my-skill#feature/install');
    });

    it('uses sourceUrl for non-GitHub sources with host-stripped source', () => {
      const result = buildUpdateInstallSource({
        source: 'acme/skills',
        sourceUrl: 'https://gitlab.example.com/acme/skills.git',
        sourceType: 'git',
        ref: 'main',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('https://gitlab.example.com/acme/skills.git#main');
    });

    it('fails closed for non-GitHub lock entries missing sourceUrl', () => {
      const result = buildUpdateInstallSource({
        source: 'acme/skills',
        sourceType: 'git',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBeNull();
    });

    it('falls back to sourceUrl when skillPath is missing', () => {
      const result = buildUpdateInstallSource({
        source: 'owner/repo',
        sourceUrl: 'https://github.com/owner/repo.git',
        ref: 'feature/install',
      });
      expect(result).toBe('https://github.com/owner/repo.git#feature/install');
    });
  });

  describe('buildLocalUpdateSource', () => {
    it('appends skill folder from skillPath with ref', () => {
      const result = buildLocalUpdateSource({
        source: 'owner/repo',
        sourceType: 'github',
        ref: 'main',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('owner/repo/skills/my-skill#main');
    });

    it('appends skill folder from skillPath without ref', () => {
      const result = buildLocalUpdateSource({
        source: 'owner/repo',
        sourceType: 'github',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('owner/repo/skills/my-skill');
    });

    it('keeps root-level skillPath from collapsing to trailing slash', () => {
      const result = buildLocalUpdateSource({
        source: 'owner/repo',
        sourceType: 'github',
        skillPath: 'SKILL.md',
      });
      expect(result).toBe('owner/repo');
    });

    it('falls back to bare source when skillPath is missing', () => {
      const result = buildLocalUpdateSource({
        source: 'owner/repo',
        sourceType: 'github',
        ref: 'main',
      });
      expect(result).toBe('owner/repo#main');
    });

    it('does not append skill folder for SSH sources (would produce unclonable URL)', () => {
      const result = buildLocalUpdateSource({
        source: 'git@gitea.example.com:owner/repo.git',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('git@gitea.example.com:owner/repo.git');
    });

    it('keeps ref on SSH sources even when skill folder is dropped', () => {
      const result = buildLocalUpdateSource({
        source: 'git@gitea.example.com:owner/repo.git',
        ref: 'main',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('git@gitea.example.com:owner/repo.git#main');
    });

    it('does not append skill folder for ssh:// sources without a .git suffix', () => {
      const result = buildLocalUpdateSource({
        source: 'ssh://git@gitea.example.com/owner/repo',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('ssh://git@gitea.example.com/owner/repo');
    });

    it('does not append skill folder for self-hosted HTTPS .git URLs', () => {
      const result = buildLocalUpdateSource({
        source: 'https://gitea.example.com/owner/repo.git',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('https://gitea.example.com/owner/repo.git');
    });

    it('appends skill folder for github.com HTTPS URLs', () => {
      const result = buildLocalUpdateSource({
        source: 'https://github.com/owner/repo',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('https://github.com/owner/repo/skills/my-skill');
    });

    it('uses sourceUrl for self-hosted GitLab project lock entries', () => {
      const result = buildLocalUpdateSource({
        source: 'acme/skills',
        sourceUrl: 'https://gitlab.example.com/acme/skills.git',
        sourceType: 'git',
        ref: 'main',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('https://gitlab.example.com/acme/skills.git#main');
    });

    it('fails closed for generic git shorthand without sourceUrl', () => {
      const result = buildLocalUpdateSource({
        source: 'acme/skills',
        sourceType: 'git',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBeNull();
    });

    it('fails closed for legacy GitLab shorthands without sourceUrl', () => {
      const result = buildLocalUpdateSource({
        source: 'acme/skills',
        sourceType: 'gitlab',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBeNull();
    });
  });

  describe('shouldUseFullDepthForUpdate', () => {
    it('returns true for SSH sources that cannot append the locked skill path', () => {
      expect(
        shouldUseFullDepthForUpdate({
          source: 'git@gitea.example.com:owner/repo.git',
          sourceType: 'git',
          skillPath: 'plugins/example/skills/deep-skill/SKILL.md',
        })
      ).toBe(true);
    });

    it('returns true for ssh:// sources without a .git suffix', () => {
      expect(
        shouldUseFullDepthForUpdate({
          source: 'ssh://git@gitea.example.com/owner/repo',
          sourceType: 'git',
          skillPath: 'plugins/example/skills/deep-skill/SKILL.md',
        })
      ).toBe(true);
    });

    it('returns true for self-hosted .git URLs', () => {
      expect(
        shouldUseFullDepthForUpdate({
          source: 'owner/repo',
          sourceUrl: 'https://gitea.example.com/owner/repo.git',
          sourceType: 'git',
          skillPath: 'plugins/example/skills/deep-skill/SKILL.md',
        })
      ).toBe(true);
    });

    it('returns false for GitHub sources that can append the locked skill path', () => {
      expect(
        shouldUseFullDepthForUpdate({
          source: 'owner/repo',
          sourceType: 'github',
          skillPath: 'plugins/example/skills/deep-skill/SKILL.md',
        })
      ).toBe(false);
    });

    it('returns false when no skillPath is recorded', () => {
      expect(
        shouldUseFullDepthForUpdate({
          source: 'git@gitea.example.com:owner/repo.git',
          sourceType: 'git',
        })
      ).toBe(false);
    });
  });

  describe('lockedSubpathForUpdate', () => {
    it('returns the locked folder for generic Git sources', () => {
      expect(
        lockedSubpathForUpdate({
          source: 'owner/repo',
          sourceUrl: 'https://gitea.example.com/owner/repo.git',
          sourceType: 'git',
          skillPath: 'skills/skill-a/SKILL.md',
        })
      ).toBe('skills/skill-a');
    });

    it('strips lowercase and mixed-case skill.md filenames when deriving subpaths', () => {
      expect(
        buildUpdateInstallSource({
          source: 'owner/repo',
          sourceType: 'github',
          skillPath: 'logs-support/skill.md',
        })
      ).toBe('owner/repo/logs-support');
      expect(
        buildUpdateInstallSource({
          source: 'owner/repo',
          sourceType: 'github',
          skillPath: 'skill.md',
        })
      ).toBe('owner/repo');
      expect(
        lockedSubpathForUpdate({
          source: 'owner/repo',
          sourceUrl: 'https://gitea.example.com/owner/repo.git',
          sourceType: 'git',
          skillPath: 'skills/skill-a/Skill.md',
        })
      ).toBe('skills/skill-a');
    });

    it('returns undefined for a skill at the repository root', () => {
      expect(
        lockedSubpathForUpdate({
          source: 'git@gitea.example.com:owner/repo.git',
          sourceType: 'git',
          skillPath: 'SKILL.md',
        })
      ).toBeUndefined();
    });

    it('returns undefined for GitHub sources, which carry the folder in the URL', () => {
      expect(
        lockedSubpathForUpdate({
          source: 'owner/repo',
          sourceType: 'github',
          skillPath: 'skills/skill-a/SKILL.md',
        })
      ).toBeUndefined();
    });
  });
});

describe('buildGitHubCompareUrl', () => {
  const oldCommit = 'a'.repeat(40);
  const newCommit = 'b'.repeat(40);
  const repo = 'https://github.com/example/skills.git';

  it('links the installed and upstream commits', () => {
    expect(buildGitHubCompareUrl(repo, oldCommit, newCommit)).toBe(
      `https://github.com/example/skills/compare/${oldCommit}..${newCommit}`
    );
  });

  it.each([
    'git@github.com:example/skills.git',
    'ssh://git@github.com/example/skills.git',
    'ssh://git@github.com:22/example/skills.git',
    'ssh://git@ssh.github.com:443/example/skills.git',
  ])('links updates installed from %s', (source) => {
    expect(buildGitHubCompareUrl(source, oldCommit, newCommit)).toBe(
      `https://github.com/example/skills/compare/${oldCommit}..${newCommit}`
    );
  });

  it.each([
    'git@gitlab.com:example/skills.git',
    'ssh://git@github.example.com/example/skills.git',
    'ssh://git@github.com:2222/example/skills.git',
    'https://github.com/example/skills.git?token=secret',
    'https://github.com/example/skills.git#main',
    'example/skills',
  ])('does not invent public GitHub links for %s', (source) => {
    expect(buildGitHubCompareUrl(source, oldCommit, newCommit)).toBeUndefined();
  });

  it('omits links without distinct commits or a GitHub repository URL', () => {
    expect(buildGitHubCompareUrl(repo, undefined, newCommit)).toBeUndefined();
    expect(buildGitHubCompareUrl(repo, oldCommit, 'main')).toBeUndefined();
    expect(buildGitHubCompareUrl(repo, newCommit, newCommit)).toBeUndefined();
    expect(
      buildGitHubCompareUrl('https://gitlab.com/org/repo', oldCommit, newCommit)
    ).toBeUndefined();
  });
});
