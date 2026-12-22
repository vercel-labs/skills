import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { parseSource } from '../../sources/parser.ts';
import {
  buildGitHubCompareUrl,
  buildLocalUpdateSource,
  buildUpdateInstallSource,
  lockedSubpathForUpdate,
  matchesUpdateSource,
  shellQuote,
  shouldUseFullDepthForUpdate,
} from './source.ts';

describe('update-source', () => {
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

  it('preserves a locked ref containing @ without adding a skill filter', () => {
    const ref = 'release/team@v2';
    const source = buildUpdateInstallSource({ source: 'owner/repo', sourceType: 'github', ref });
    const parsed = parseSource(source!);
    expect(parsed.ref).toBe(ref);
    expect(parsed.skillFilter).toBeUndefined();
  });

  it.each([
    ['gitlab', 'https://gitlab.com/group/team/repo', 'skills/review'],
    ['github', 'owner/repo', 'skills/c#'],
  ])('keeps ambiguous %s folders out of the clone URL and ref', (sourceType, source, folder) => {
    const entry = { source, sourceType, skillPath: `${folder}/SKILL.md`, ref: 'release' };
    for (const build of [buildLocalUpdateSource, buildUpdateInstallSource]) {
      const parsed = parseSource(build(entry)!);
      expect(parsed.url).toBe(parseSource(source).url);
      expect(parsed.ref).toBe('release');
    }
    expect(lockedSubpathForUpdate(entry)).toBe(folder);
  });

  describe('buildLocalUpdateSource', () => {
    it('appends skill folder for github.com HTTPS URLs', () => {
      const result = buildLocalUpdateSource({
        source: 'https://github.com/owner/repo',
        skillPath: 'skills/my-skill/SKILL.md',
      });
      expect(result).toBe('https://github.com/owner/repo/skills/my-skill');
    });
  });

  describe('shouldUseFullDepthForUpdate', () => {
    it('returns true for ssh:// sources without a .git suffix', () => {
      expect(
        shouldUseFullDepthForUpdate({
          source: 'ssh://git@gitea.example.com/owner/repo',
          sourceType: 'git',
          skillPath: 'plugins/example/skills/deep-skill/SKILL.md',
        })
      ).toBe(true);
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
  });
});

describe('buildGitHubCompareUrl', () => {
  const oldCommit = 'a'.repeat(40);
  const newCommit = 'b'.repeat(40);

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

  const pasted = [
    'owner/repo',
    'https://example.com/a.git#feature%2Fx',
    "/tmp/my team's skills",
    '$(echo pwned) `id` "x" & ; | * ~ !',
    '~/skills',
    '代码审查',
  ];

  it.skipIf(process.platform === 'win32')('quotes values that a POSIX shell reads back', () => {
    const script = `printf '%s\\n' ${pasted.map((value) => shellQuote(value)).join(' ')}`;
    expect(execFileSync('sh', ['-c', script], { encoding: 'utf-8' })).toBe(
      `${pasted.join('\n')}\n`
    );
  });

  it('quotes values for Windows shells and strips terminal escapes', () => {
    expect(shellQuote('owner/repo', 'win32')).toBe('owner/repo');
    expect(shellQuote('C:\\my skills', 'win32')).toBe('"C:\\my skills"');
    expect(shellQuote("it's $(whoami)", 'win32')).toBe("'it''s $(whoami)'");
    expect(shellQuote('\x1b[2Jalpha')).toBe('alpha');
  });
});
