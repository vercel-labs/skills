import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { parseSource } from '../../sources/parser.ts';
import {
  buildGitHubCompareUrl,
  buildLocalUpdateSource,
  buildReinstallCommands,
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
    ['github', 'https://github.com/owner/repo', 'skills/my-skill'],
    ['github', 'https://github.com/owner/repo', 'tree/docs'],
    ['github', 'github.com/owner/repo', 'tree/docs'],
    ['github', 'owner/repo', 'skills/review:code'],
    ['github', 'owner/repo', 'skills/line\nbreak'],
  ])('keeps the URL and ref for %s source %s with folder %s', (sourceType, source, folder) => {
    const entry = { source, sourceType, skillPath: `${folder}/SKILL.md`, ref: 'release' };
    for (const build of [buildLocalUpdateSource, buildUpdateInstallSource]) {
      const parsed = parseSource(build(entry)!);
      expect(parsed.url).toBe(parseSource(source).url);
      expect(parsed.ref).toBe('release');
    }
    expect(lockedSubpathForUpdate(entry)).toBe(folder);
  });

  describe('shouldUseFullDepthForUpdate', () => {
    it('does not append the skill folder to scp-style sources with any SSH user', () => {
      const entry = {
        source: 'deploy@git.example.com:team/skills',
        sourceType: 'git',
        ref: 'release',
        skillPath: 'skills/review/SKILL.md',
      };
      expect(shouldUseFullDepthForUpdate(entry)).toBe(true);
      expect(buildLocalUpdateSource(entry)).toBe('deploy@git.example.com:team/skills#release');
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
    const quoted = pasted.map((value) => shellQuote(value));
    expect(quoted.every((value) => value !== null)).toBe(true);
    const script = `printf '%s\\n' ${quoted.join(' ')}`;
    expect(execFileSync('sh', ['-c', script], { encoding: 'utf-8' })).toBe(
      `${pasted.join('\n')}\n`
    );
  });

  it('quotes safe Windows values, strips terminal escapes, and rejects unsafe cross-shell values', () => {
    expect(shellQuote('owner/repo', 'win32')).toBe('owner/repo');
    expect(shellQuote('C:\\my skills', 'win32')).toBe('"C:\\my skills"');
    expect(shellQuote("/tmp/my team's skills", 'win32')).toBe('"/tmp/my team\'s skills"');
    expect(shellQuote('代码审查', 'win32')).toBe('"代码审查"');
    expect(shellQuote('\x1b[2Jalpha', 'win32')).toBe('alpha');

    for (const unsafe of [
      "it's $(whoami)",
      'skill$x&calc',
      'a&calc',
      'a|calc',
      '%COMSPEC%',
      '!PATH!',
      'a^&calc',
      'a" & calc',
      'a`n calc',
      'a;calc',
      'a<in>out',
      'a\u201d;calc',
      'C:\\skills\\',
      'a\ncalc',
      'a\rcalc',
      '\x1b[2J',
    ]) {
      expect(shellQuote(unsafe, 'win32'), unsafe).toBeNull();
    }
    expect(shellQuote('a\ncalc', 'linux')).toBeNull();
    expect(shellQuote('a\rcalc', 'linux')).toBeNull();
  });

  it('does not combine skills copied to different agents from one source', () => {
    const { commands } = buildReinstallCommands(
      'local',
      [
        { name: 'one', copyAgents: ['claude-code'] },
        { name: 'two', copyAgents: ['cursor'] },
      ],
      true
    );
    expect(commands).toEqual([
      'npx skills add local --skill one --agent claude-code --copy -g -y',
      'npx skills add local --skill two --agent cursor --copy -g -y',
    ]);
  });

  it('omits Windows reinstall commands when source, skill name, or rename is unsafe', () => {
    expect(
      buildReinstallCommands('owner/repo$x&calc', [{ name: 'alpha' }], false, 'win32')
    ).toEqual({
      commands: [],
      omitted: [{ name: 'alpha' }],
    });

    expect(
      buildReinstallCommands(
        'owner/repo',
        [
          { name: 'alpha' },
          { name: 'evil$x&calc' },
          { name: 'safe-local', skillName: 'evil%COMSPEC%' },
          { name: 'evil" & calc', skillName: 'upstream' },
          { name: 'evil`id`', skillName: 'upstream' },
        ],
        true,
        'win32'
      )
    ).toEqual({
      commands: ['npx skills add owner/repo --skill alpha -g -y'],
      omitted: [
        { name: 'evil$x&calc' },
        { name: 'safe-local', skillName: 'evil%COMSPEC%' },
        { name: 'evil" & calc', skillName: 'upstream' },
        { name: 'evil`id`', skillName: 'upstream' },
      ],
    });

    // Reject option-shaped (`-*`) and wildcard (`*`) arguments on every platform.
    expect(buildReinstallCommands('--no-config', [{ name: 'alpha' }], true, 'linux')).toEqual({
      commands: [],
      omitted: [{ name: 'alpha' }],
    });

    expect(
      buildReinstallCommands(
        'owner/repo',
        [
          { name: 'alpha' },
          { name: '--no-config' },
          { name: '\x1b[31m--all' },
          { name: '*' },
          { name: 'safe-local', skillName: '--all' },
          { name: '--no-config', skillName: 'upstream' },
        ],
        true,
        'linux'
      )
    ).toEqual({
      commands: ['npx skills add owner/repo --skill alpha -g -y'],
      omitted: [
        { name: '--no-config' },
        { name: '\x1b[31m--all' },
        { name: '*' },
        { name: 'safe-local', skillName: '--all' },
        { name: '--no-config', skillName: 'upstream' },
      ],
    });
  });
});
