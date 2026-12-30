import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/utils/test-utils.ts';

// A file:// source cannot carry a #ref, so the fixture is reached through an
// HTTPS Git URL that git rewrites to the local repository.
// The global lock only tracks sources with an owner/repo path.
const SOURCE = 'https://git.example.test/owner/skills.git';

const PROXY_ENV_VARS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
];

describe('lock commit pin', () => {
  let root: string;
  let project: string;
  let repo: string;
  let env: Record<string, string>;

  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: repo,
      encoding: 'utf-8',
    }).trim();
  const publish = (body: string, names = ['alpha']): string => {
    for (const name of names) {
      mkdirSync(join(repo, 'skills', name), { recursive: true });
      writeFileSync(
        join(repo, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name}\n---\n${body}\n`
      );
    }
    git('add', '.');
    git('commit', '-q', '-m', body);
    return git('rev-parse', 'HEAD');
  };
  const cli = (...args: string[]) => runCli(args, project, env);
  const add = () => cli('add', SOURCE, '--skill', 'alpha', '-a', 'universal', '-y');
  const lockPath = () => join(project, 'skills-lock.json');
  const readLock = () => JSON.parse(readFileSync(lockPath(), 'utf-8'));
  const lockEntry = () => readLock().skills.alpha;
  const installedBody = (name = 'alpha') =>
    readFileSync(join(project, '.agents', 'skills', name, 'SKILL.md'), 'utf-8');
  const clearInstall = () => rmSync(join(project, '.agents'), { recursive: true, force: true });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-commit-pin-'));
    project = join(root, 'project');
    repo = join(root, 'repo');
    mkdirSync(join(repo, 'skills', 'alpha'), { recursive: true });
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    env = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(repo).href}.insteadOf`,
      GIT_CONFIG_VALUE_0: SOURCE,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function setAge(minutes: number, verifiedOnly?: boolean) {
    env.SKILLS_CONFIG = join(root, 'config.yaml');
    writeFileSync(
      env.SKILLS_CONFIG,
      JSON.stringify({ git: { minimumAge: minutes, verifiedOnly } })
    );
  }

  it('requires verification by default and warns when explicitly disabled', () => {
    publish('unsigned');
    setAge(60);
    const blocked = add();
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stdout + blocked.stderr).toContain('SKILLS_VERIFICATION_UNSUPPORTED');
    expect(existsSync(lockPath())).toBe(false);
    setAge(60, false);
    const fallback = add();
    expect(fallback.stdout + fallback.stderr).toContain('SKILLS_UNVERIFIED_COMMIT_AGE');
    expect(fallback.stdout + fallback.stderr).toContain('SKILLS_COMMIT_AGE_BLOCKED');
  });

  it('checks the resolved commit before adding, restoring or updating a Git skill', () => {
    const v1 = publish('v1');
    setAge(1440, false);
    const blocked = add();
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stdout + blocked.stderr).toContain('SKILLS_COMMIT_AGE_BLOCKED');
    expect(existsSync(lockPath())).toBe(false);
    expect(existsSync(join(project, '.agents', 'skills', 'alpha'))).toBe(false);

    setAge(0, false);
    expect(add().exitCode).toBe(0);
    publish('v2');
    setAge(1440, false);
    const update = cli('update', '-y', '--json');
    expect(update.exitCode).toBe(1);
    expect(JSON.parse(update.stdout)).toMatchObject([
      { status: 'failed', error: expect.stringContaining('SKILLS_COMMIT_AGE_BLOCKED') },
    ]);
    expect(installedBody()).toContain('v1');
    expect(lockEntry().commit).toBe(v1);
    clearInstall();
    const restore = cli('install', '--frozen-lockfile');
    expect(restore.exitCode).toBe(1);
    expect(restore.stdout + restore.stderr).toContain('1440 minutes');
    expect(existsSync(join(project, '.agents', 'skills', 'alpha'))).toBe(false);
  });

  it('restores an old pin even when the branch tip is too recent to use', () => {
    vi.stubEnv('GIT_COMMITTER_DATE', '2020-01-01T00:00:00Z');
    try {
      publish('old pin');
    } finally {
      vi.unstubAllEnvs();
    }
    setAge(10080, false);
    expect(add().exitCode).toBe(0);
    publish('recent tip');
    const use = cli('use', SOURCE, '--skill', 'alpha');
    expect(use.exitCode).toBe(1);
    expect(use.stderr).toContain('SKILLS_COMMIT_AGE_BLOCKED');

    clearInstall();
    expect(cli('install', '--frozen-lockfile').exitCode).toBe(0);
    expect(installedBody()).toContain('old pin');
  });

  it('only backfills a missing commit when the policy allows it', () => {
    const commit = publish('v1');
    expect(add().exitCode).toBe(0);
    const lock = readLock();
    delete lock.skills.alpha.commit;
    writeFileSync(lockPath(), JSON.stringify(lock));

    setAge(60, false);
    const skipped = cli('install');
    expect(skipped.exitCode).toBe(0);
    expect(skipped.stdout + skipped.stderr).toContain('SKILLS_COMMIT_AGE_BLOCKED');
    expect(lockEntry().commit).toBeUndefined();

    setAge(0);
    expect(cli('install').exitCode).toBe(0);
    expect(lockEntry().commit).toBe(commit);
  });

  it('keeps an edited agent copy when the Git source changes', () => {
    publish('v1');
    mkdirSync(join(project, '.claude'));
    expect(cli('add', SOURCE, '-a', 'universal', 'claude-code', '--copy', '-y').exitCode).toBe(0);
    const copy = join(project, '.claude', 'skills', 'alpha', 'SKILL.md');
    writeFileSync(copy, `${readFileSync(copy, 'utf-8')}mine\n`);
    const before = lockEntry();
    publish('v2');

    const update = cli('update', '-p', '-y');
    expect(update.exitCode).toBe(0);
    expect(update.stdout + update.stderr).toContain('Local changes would be overwritten');
    expect(readFileSync(copy, 'utf-8')).toContain('mine');
    expect(installedBody()).toContain('v1');
    expect(lockEntry()).toEqual(before);

    expect(cli('update', '-p', '-y', '--force').exitCode).toBe(0);
    expect(readFileSync(copy, 'utf-8')).toContain('v2');
  });

  it('pins an older lock entry without a commit on update', () => {
    const v1 = publish('v1');
    expect(add().exitCode).toBe(0);
    const lock = JSON.parse(readFileSync(lockPath(), 'utf-8'));
    delete lock.skills.alpha.commit;
    writeFileSync(lockPath(), JSON.stringify(lock));

    expect(cli('update', '-y').exitCode).toBe(0);
    expect(lockEntry().commit).toBe(v1);
  });

  it('pins the locked folder when a GitHub project lock also records a clone URL', () => {
    publish('nested');
    expect(add().exitCode).toBe(0);
    writeFileSync(join(repo, 'SKILL.md'), '---\nname: alpha\ndescription: root\n---\nroot\n');
    git('add', '.');
    git('commit', '-q', '-m', 'Add another alpha at the root');
    const lock = readLock();
    delete lock.skills.alpha.commit;
    lock.skills.alpha.sourceType = 'github';
    lock.skills.alpha.source = 'owner/skills';
    lock.skills.alpha.sourceUrl = 'https://github.com/owner/skills.git';
    env.GIT_CONFIG_VALUE_0 = lock.skills.alpha.sourceUrl;
    writeFileSync(lockPath(), JSON.stringify(lock));

    expect(cli('install', '-a', 'universal').exitCode).toBe(0);
    expect(lockEntry().commit).toBe(git('rev-parse', 'HEAD'));
  });

  it('install records missing commits only for matching skills and is idempotent', () => {
    publish('v1', ['alpha', 'outdated', 'edited', 'missing', 'partial']);
    git('branch', 'stable');
    mkdirSync(join(project, '.claude'));
    expect(
      cli('add', `${SOURCE}#stable`, '-a', 'universal', 'claude-code', '--copy', '-y').exitCode
    ).toBe(0);
    publish('main changed', ['alpha']);
    git('checkout', '-q', 'stable');
    const stable = publish('stable changed', ['outdated']);
    const beforeLock = readLock();
    for (const name of Object.keys(beforeLock.skills)) {
      delete beforeLock.skills[name].commit;
    }
    writeFileSync(lockPath(), JSON.stringify(beforeLock));
    const skillDir = (name: string) => join(project, '.agents', 'skills', name);
    const editedCopy = join(project, '.claude', 'skills', 'edited', 'SKILL.md');
    const edit = installedBody('edited').replace('name: edited', 'name: locally-renamed');
    writeFileSync(editedCopy, edit);
    rmSync(skillDir('missing'), { recursive: true });
    rmSync(join(project, '.claude', 'skills', 'missing'), { recursive: true });
    rmSync(join(project, '.claude', 'skills', 'partial', 'SKILL.md'));
    const before = ['alpha', 'outdated', 'edited'].map(installedBody);

    const install = () => cli('install', '-a', 'universal', 'claude-code');
    const pinned = install();
    expect(pinned.exitCode, pinned.stdout + pinned.stderr).toBe(0);
    expect(pinned.stdout).toContain(
      'Recorded the installed commit for 1 skill in skills-lock.json'
    );
    // `missing` is restored from the tracked ref and records its commit like any restore
    expect(readLock()).toEqual({
      ...beforeLock,
      skills: {
        ...beforeLock.skills,
        alpha: { ...beforeLock.skills.alpha, commit: stable },
        missing: { ...beforeLock.skills.missing, commit: stable },
      },
    });
    expect(['alpha', 'outdated', 'edited'].map(installedBody)).toEqual(before);
    expect(readFileSync(editedCopy, 'utf-8')).toBe(edit);
    expect(existsSync(skillDir('missing'))).toBe(true);
    const first = readFileSync(lockPath(), 'utf-8');
    expect(install().exitCode).toBe(0);
    expect(readFileSync(lockPath(), 'utf-8')).toBe(first);
  });

  it.each(['git@github.com:'])(
    'only updates matching project skills from the selected source and tracked ref via %s',
    (transport) => {
      const github = 'example/skills';
      const ssh = `${transport}${github}.git`;
      const other = 'https://git.example.test/owner/another.git';
      // The github.com ssh fixture makes `skills check` query api.github.com, so proxied
      // environments need their proxy variables. runCli otherwise drops them.
      for (const name of PROXY_ENV_VARS) {
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
      }
      env.GIT_CONFIG_COUNT = '2';
      env.GIT_CONFIG_VALUE_0 = ssh;
      env.GIT_CONFIG_KEY_1 = env.GIT_CONFIG_KEY_0!;
      env.GIT_CONFIG_VALUE_1 = other;
      publish('initial', ['alpha', 'beta', 'unselected']);
      git('branch', 'stable');
      expect(
        cli('add', `${ssh}#stable`, '-s', 'alpha', 'beta', '-a', 'universal', '-y').exitCode
      ).toBe(0);
      expect(
        cli('add', `${other}#stable`, '-s', 'unselected', '-a', 'universal', '-y').exitCode
      ).toBe(0);
      publish('default branch', ['alpha', 'beta', 'unselected']);
      git('checkout', '-q', 'stable');
      const stable = publish('stable branch', ['alpha', 'beta', 'unselected']);
      const before = readLock();

      const invalid = cli('update', '-p', '--source', github, '--lockfil-only');
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stderr).toContain('--lockfil-only');
      expect(invalid.stderr).not.toMatch(/\n\s+at /);
      expect(readLock()).toEqual(before);

      const check = cli('check', '-p', '--source', `https://github.com/${github}`);
      expect(check.exitCode).toBe(1);
      expect(check.stdout).toContain(
        '2 skill(s) can be updated; run npx skills update with the same filters'
      );
      expect(check.stdout).not.toContain('unselected has an update');
      expect(readLock()).toEqual(before);

      expect(cli('update', '-p', '-y', '--source', github, 'alpha', 'unselected').exitCode).toBe(0);
      expect(installedBody()).toContain('stable branch');
      expect(installedBody('beta')).toContain('initial');
      expect(installedBody('unselected')).toContain('initial');

      expect(cli('update', '-p', '-y', `--source=${github}`).exitCode).toBe(0);
      expect(installedBody('beta')).toContain('stable branch');
      expect(installedBody('unselected')).toContain('initial');
      expect(readLock().skills).toMatchObject({
        alpha: { sourceUrl: ssh, ref: 'stable', commit: stable },
        beta: { sourceUrl: ssh, ref: 'stable', commit: stable },
        unselected: before.skills.unselected,
      });
    }
  );

  it('applies the source filter to the global lock without reading the project lock', () => {
    env.HOME = join(root, 'home');
    const other = 'https://git.example.test/owner/another.git';
    env.GIT_CONFIG_COUNT = '2';
    env.GIT_CONFIG_KEY_1 = env.GIT_CONFIG_KEY_0!;
    env.GIT_CONFIG_VALUE_1 = other;
    publish('initial', ['alpha', 'beta']);
    expect(cli('add', SOURCE, '-s', 'alpha', '-g', '-a', 'universal', '-y').exitCode).toBe(0);
    expect(cli('add', other, '-s', 'beta', '-g', '-a', 'universal', '-y').exitCode).toBe(0);
    writeFileSync(lockPath(), 'invalid project lock');
    publish('new content', ['alpha', 'beta']);

    expect(cli('update', '--global', '--source', SOURCE, '-y').exitCode).toBe(0);
    const globalBody = (name: string) =>
      readFileSync(join(env.HOME!, '.agents', 'skills', name, 'SKILL.md'), 'utf-8');
    expect(globalBody('alpha')).toContain('new content');
    expect(globalBody('beta')).toContain('initial');
    expect(readFileSync(lockPath(), 'utf-8')).toBe('invalid project lock');
  });

  it('suggests --source when a positional argument looks like a source', () => {
    publish('v1');
    expect(cli('add', SOURCE, '-a', 'universal', '-y').exitCode).toBe(0);

    const result = cli('update', '-p', '-y', 'owner/skills');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('npx skills update --source owner/skills');
  });

  describe('experimental_sync', () => {
    const sync = (...flags: string[]) =>
      cli('experimental_sync', '-y', '-a', 'universal', ...flags);
    const declare = (skills: unknown[]) =>
      writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'project', skills }));

    it('restores the locked commit under --frozen-lockfile after upstream moves on', () => {
      declare([SOURCE]);
      const v1 = publish('v1');
      expect(sync('--no-frozen-lockfile').exitCode).toBe(0);
      expect(lockEntry().commit).toBe(v1);
      const before = readFileSync(lockPath(), 'utf-8');

      publish('v2');
      clearInstall();

      expect(sync('--frozen-lockfile').exitCode).toBe(0);
      expect(installedBody()).toContain('v1');
      expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
    });

    it('still fails when a requested skill is missing from the lock', () => {
      declare([{ source: SOURCE, skills: ['alpha'] }]);
      publish('v1');
      expect(sync('--no-frozen-lockfile').exitCode).toBe(0);

      publish('v2', ['beta']);
      declare([{ source: SOURCE, skills: ['alpha', 'beta'] }]);

      const frozen = sync('--frozen-lockfile');
      expect(frozen.exitCode).toBe(1);
      expect(frozen.stdout + frozen.stderr).toContain('beta');
    });
  });
});
