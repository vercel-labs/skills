import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';
import { runCli } from '../src/utils/test-utils.ts';
import { computeSkillFolderHash } from '../src/skills/hash.ts';

describe('update discovery for tracked Git sources', () => {
  let root: string;
  let repo: string;
  let project: string;
  let home: string;
  let url: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: repo,
      stdio: 'ignore',
    });
  function skill(name: string, metadata = '') {
    const dir = join(repo, 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name}\n${metadata}---\n`
    );
  }
  const commit = (message: string) => {
    git('add', '.');
    git('commit', '-q', '-m', message);
  };
  const cli = (args: string[]) => runCli(args, project, { HOME: home });
  const projectLock = () =>
    JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf8')).skills;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-update-discover-'));
    repo = join(root, 'repo');
    project = join(root, 'project');
    home = join(root, 'home');
    mkdirSync(repo);
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(home);
    git('init', '-q');
    skill('alpha');
    commit('alpha');
    url = pathToFileURL(repo).href;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('installs new skills only when --discover is supplied, recording source and ref', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    skill('beta');
    commit('beta');
    const withoutDiscover = cli(['update', '-p', '-y']);
    expect(withoutDiscover.exitCode).toBe(0);
    expect(withoutDiscover.stdout).toContain('1 new skill available');
    expect(withoutDiscover.stdout).toContain('beta');
    expect(withoutDiscover.stdout).toContain('npx skills update -p --discover');
    expect(projectLock().beta).toBeUndefined();
    const result = cli(['update', '-p', '-y', '--discover']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('npx skills update -p --discover');
    expect(projectLock().beta).toMatchObject({
      sourceType: 'git',
      sourceUrl: url,
      skillPath: 'skills/beta/SKILL.md',
    });
    expect(projectLock().beta.commit).toMatch(/^[a-f0-9]{40}$/);
    expect(existsSync(join(project, '.claude', 'skills', 'beta', 'SKILL.md'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'leaves an unwritable lock and install paths ready to retry',
    () => {
      expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
      skill('beta');
      commit('beta');
      const lockPath = join(project, 'skills-lock.json');
      const installed = join(project, '.agents', 'skills', 'beta', 'SKILL.md');
      chmodSync(lockPath, 0o444);
      try {
        const result = cli(['update', '-p', '-y', '--discover']);
        expect(result.exitCode).toBe(1);
        expect(projectLock().beta).toBeUndefined();
        expect(existsSync(installed)).toBe(false);
      } finally {
        chmodSync(lockPath, 0o644);
      }

      expect(cli(['update', '-p', '-y', '--discover']).exitCode).toBe(0);
      expect(existsSync(installed)).toBe(true);
      expect(projectLock().beta).toBeDefined();
    }
  );

  it('updates a locked skill below the discovery depth while installing a new skill', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    const skillPath = 'docs/a/b/c/d/e/f/alpha/SKILL.md';
    mkdirSync(dirname(join(repo, skillPath)), { recursive: true });
    rmSync(join(repo, 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(repo, skillPath), '---\nname: alpha\ndescription: Updated alpha\n---\n');
    skill('beta');
    commit('move alpha and add beta');

    const remote = 'https://github.com/example/repo.git';
    const lockPath = join(project, 'skills-lock.json');
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    Object.assign(lock.skills.alpha, {
      source: 'example/repo',
      sourceType: 'github',
      sourceUrl: remote,
      skillPath,
    });
    writeFileSync(lockPath, JSON.stringify(lock));

    const result = runCli(['update', '-p', '-y', '--discover'], project, {
      HOME: home,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${url}.insteadOf`,
      GIT_CONFIG_VALUE_0: remote,
    });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(join(project, '.claude', 'skills', 'alpha', 'SKILL.md'), 'utf8')).toContain(
      'Updated alpha'
    );
    expect(projectLock().alpha.skillPath).toBe(skillPath);
    expect(projectLock().beta.skillPath).toBe('skills/beta/SKILL.md');
  });

  it('does not overwrite a pre-existing untracked directory', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    const existing = join(project, '.agents', 'skills', 'beta');
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, 'notes.txt'), 'keep me');
    skill('beta');
    commit('beta');
    cli(['update', '-p', '-y', '--discover']);
    expect(readFileSync(join(existing, 'notes.txt'), 'utf8')).toBe('keep me');
    expect(projectLock().beta).toBeUndefined();
  });

  it('does not automatically install internal skills', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    skill('beta', 'metadata:\n  internal: true\n');
    commit('internal');
    runCli(['update', '-p', '-y', '--discover'], project, {
      HOME: home,
      INSTALL_INTERNAL_SKILLS: '1',
    });
    expect(projectLock().beta).toBeUndefined();
  });

  it('keeps an untracked skill in another agent directory', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    const existing = join(project, '.windsurf', 'skills', 'beta');
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, 'SKILL.md'), 'my own skill');
    skill('beta');
    commit('beta');
    const result = cli(['update', '-p', '-y', '--discover']);
    expect(result.stderr).toContain('install path already exists');
    expect(readFileSync(join(existing, 'SKILL.md'), 'utf8')).toBe('my own skill');
    expect(projectLock().beta).toBeUndefined();
  });

  it('does not install through a project skills directory linked outside the project', () => {
    if (process.platform === 'win32') return;
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    mkdirSync(join(project, '.agents'), { recursive: true });
    symlinkSync(outside, join(project, '.agents', 'skills'));
    skill('beta');
    commit('beta');

    const result = cli(['update', '-p', '-y', '--discover']);

    expect(result.stderr).toContain('outside the project');
    expect(existsSync(join(outside, 'beta'))).toBe(false);
    expect(projectLock().beta).toBeUndefined();
  });

  it('does not choose between duplicate upstream names', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    skill('beta');
    const duplicate = join(repo, 'elsewhere', 'other-beta');
    mkdirSync(duplicate, { recursive: true });
    writeFileSync(join(duplicate, 'SKILL.md'), '---\nname: beta\ndescription: different\n---\n');
    commit('duplicate beta');
    const result = cli(['update', '-p', '-y', '--discover']);
    expect(result.stderr).toContain('multiple discovered skills');
    expect(projectLock().beta).toBeUndefined();
  });

  it('installs only skills that regular add discovery would find', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    skill('beta');
    const automation = join(repo, '.automations', 'maintenance', 'repo-only');
    mkdirSync(automation, { recursive: true });
    writeFileSync(
      join(automation, 'SKILL.md'),
      '---\nname: repo-only\ndescription: Maintainer workflow\n---\n'
    );
    commit('Add a public skill and a maintainer workflow');

    const result = cli(['update', '-p', '-y', '--discover']);

    expect(result.exitCode).toBe(0);
    expect(Object.keys(projectLock()).sort()).toEqual(['alpha', 'beta']);
  });

  it('does not re-add the original name of a renamed tracked skill', () => {
    expect(
      cli(['add', url, '--skill', 'alpha', '--rename', 'alias', '-a', 'claude-code', '-y']).exitCode
    ).toBe(0);
    skill('beta');
    commit('beta');
    cli(['update', '-p', '-y', '--discover']);
    expect(projectLock().alias).toBeDefined();
    expect(projectLock().alpha).toBeUndefined();
    expect(projectLock().beta).toBeDefined();
  });

  it('does not guess when tracked skills use different install modes', () => {
    skill('gamma');
    commit('gamma');
    expect(cli(['add', url, '--skill', 'alpha', 'gamma', '-a', 'claude-code', '-y']).exitCode).toBe(
      0
    );
    const lockPath = join(project, 'skills-lock.json');
    const locked = JSON.parse(readFileSync(lockPath, 'utf8'));
    locked.skills.gamma.installMode = 'copy';
    writeFileSync(lockPath, JSON.stringify(locked));
    skill('beta');
    commit('beta');

    const result = cli(['update', '-p', '-y', '--discover']);

    expect(result.stderr).toContain('different install placements');
    expect(projectLock().beta).toBeUndefined();
  });

  it('does not add a second lock entry when a tracked file changes its skill name', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    writeFileSync(
      join(repo, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: renamed-alpha\ndescription: Updated alpha\n---\n'
    );
    commit('change name at existing path');

    const result = cli(['update', '-p', '-y', '--discover']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Updated alpha');
    expect(Object.keys(projectLock())).toEqual(['alpha']);
  });

  it('does not install a second copy when update relocates a tracked skill', () => {
    skill('team_tools');
    commit('Add team tools');
    expect(
      cli([
        'add',
        url,
        '--skill',
        'team_tools',
        '--rename',
        'team-alias',
        '-a',
        'claude-code',
        '-y',
      ]).exitCode
    ).toBe(0);
    renameSync(join(repo, 'skills', 'team_tools'), join(repo, 'skills', 'team-tools'));
    skill('team-tools');
    commit('Move the skill to its canonical slug');

    const result = cli(['update', '-p', '-y', '--discover']);

    expect(result.exitCode).toBe(0);
    expect(projectLock()['team-alias'].skillPath).toBe('skills/team-tools/SKILL.md');
    expect(projectLock()['team-tools']).toBeUndefined();
  });

  it('discovers from each tracked ref and records the ref that supplied the skill', async () => {
    const base = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    git('checkout', '-qb', 'other');
    skill('gamma');
    commit('gamma');
    const lockPath = join(project, 'skills-lock.json');
    const locked = JSON.parse(readFileSync(lockPath, 'utf8'));
    locked.skills.gamma = {
      ...locked.skills.alpha,
      ref: 'other',
      skillPath: 'skills/gamma/SKILL.md',
      computedHash: await computeSkillFolderHash(join(repo, 'skills', 'gamma')),
    };
    writeFileSync(lockPath, JSON.stringify(locked));
    skill('beta');
    commit('beta on other');
    git('checkout', '-q', base);

    const result = cli(['update', '-p', '-y', '--discover']);

    expect(result.exitCode).toBe(0);
    expect(projectLock().beta).toMatchObject({ ref: 'other', skillPath: 'skills/beta/SKILL.md' });
  });

  it('keeps check read-only even with --discover', () => {
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-y']).exitCode).toBe(0);
    const before = readFileSync(join(project, 'skills-lock.json'), 'utf8');
    skill('beta');
    commit('beta');
    expect(cli(['check', '-p', '-y', '--discover']).exitCode).toBe(0);
    expect(readFileSync(join(project, 'skills-lock.json'), 'utf8')).toBe(before);
    expect(existsSync(join(project, '.agents', 'skills', 'beta'))).toBe(false);
  });

  it('also installs newly discovered skills in global scope', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-g', '-y']).exitCode).toBe(0);
    const lockPath = join(home, '.local', 'state', 'skills', '.skill-lock.json');
    mkdirSync(join(lockPath, '..'), { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            source: url,
            sourceUrl: url,
            sourceType: 'git',
            skillPath: 'skills/alpha/SKILL.md',
            skillFolderHash: await computeSkillFolderHash(join(repo, 'skills', 'alpha')),
            installedAt: '',
            updatedAt: '',
          },
        },
      })
    );
    skill('beta');
    commit('beta');
    const withoutDiscover = cli(['update', '-g', '-y']);
    expect(withoutDiscover.exitCode).toBe(0);
    expect(withoutDiscover.stdout).toContain('1 new skill available');
    expect(withoutDiscover.stdout).toContain('beta');
    expect(withoutDiscover.stdout).toContain('npx skills update -g --discover');
    const result = cli(['update', '-g', '-y', '--discover']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('npx skills update -g --discover');
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    expect(lock.skills.beta).toMatchObject({
      sourceType: 'git',
      sourceUrl: url,
      skillPath: 'skills/beta/SKILL.md',
    });
  });

  it('records Git tree hashes and plugin names for newly discovered global GitHub skills', () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-g', '-y']).exitCode).toBe(0);
    const tree = (name: string) =>
      execFileSync('git', ['rev-parse', `HEAD:skills/${name}`], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();
    const remote = 'https://github.com/example/repo.git';
    const lockPath = join(home, '.local', 'state', 'skills', '.skill-lock.json');
    mkdirSync(join(lockPath, '..'), { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            source: 'example/repo',
            sourceUrl: remote,
            sourceType: 'github',
            skillPath: 'skills/alpha/SKILL.md',
            skillFolderHash: tree('alpha'),
            installedAt: '',
            updatedAt: '',
          },
        },
      })
    );
    skill('beta');
    mkdirSync(join(repo, '.claude-plugin'));
    writeFileSync(
      join(repo, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'demo-plugin', skills: ['./skills/alpha', './skills/beta'] })
    );
    commit('plugin adds beta');
    const result = runCli(['update', '-g', '-y', '--discover'], project, {
      HOME: home,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${url}.insteadOf`,
      GIT_CONFIG_VALUE_0: remote,
    });

    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const locked = JSON.parse(readFileSync(lockPath, 'utf8')).skills;
    expect(locked.beta).toMatchObject({
      source: 'example/repo',
      sourceType: 'github',
      skillPath: 'skills/beta/SKILL.md',
      skillFolderHash: tree('beta'),
      pluginName: 'demo-plugin',
    });
  });

  it('keeps different global source URLs separate even if their normalized names match', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    expect(cli(['add', url, '--skill', 'alpha', '-a', 'claude-code', '-g', '-y']).exitCode).toBe(0);
    const other = join(root, 'other');
    execFileSync('git', ['clone', '-q', repo, other]);
    const otherDir = join(other, 'skills', 'gamma');
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, 'SKILL.md'), '---\nname: gamma\ndescription: gamma\n---\n');
    execFileSync('git', ['-C', other, 'add', '.']);
    execFileSync('git', [
      '-C',
      other,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      'gamma',
    ]);
    cpSync(otherDir, join(home, '.claude', 'skills', 'gamma'), { recursive: true });
    const otherUrl = pathToFileURL(other).href;
    const lockPath = join(home, '.local', 'state', 'skills', '.skill-lock.json');
    mkdirSync(join(lockPath, '..'), { recursive: true });
    const entry = { source: 'same/name', sourceType: 'git', installedAt: '', updatedAt: '' };
    writeFileSync(
      lockPath,
      JSON.stringify({
        version: 3,
        skills: {
          alpha: {
            ...entry,
            sourceUrl: url,
            skillPath: 'skills/alpha/SKILL.md',
            skillFolderHash: await computeSkillFolderHash(join(repo, 'skills', 'alpha')),
          },
          gamma: {
            ...entry,
            sourceUrl: otherUrl,
            skillPath: 'skills/gamma/SKILL.md',
            skillFolderHash: await computeSkillFolderHash(otherDir),
          },
        },
      })
    );
    skill('beta');
    commit('beta');

    const result = cli(['update', '-g', '-y', '--discover']);

    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const locked = JSON.parse(readFileSync(lockPath, 'utf8')).skills;
    expect(locked.beta).toMatchObject({ sourceUrl: url, skillPath: 'skills/beta/SKILL.md' });
    expect(locked.gamma.sourceUrl).toBe(otherUrl);
  });
});
