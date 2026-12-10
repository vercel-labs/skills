import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { computeSkillFolderHash } from '../src/lock/local.ts';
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

  const installBeforeUpstreamTracksSkill = async (): Promise<void> => {
    env.GIT_CONFIG_VALUE_0 = 'https://github.com/example/skills.git';
    const skillDir = join(repo, '.agents', 'skills', 'alpha');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: alpha\ndescription: Alpha\n---\n');
    git('add', '.');
    git('commit', '-qm', 'publish alpha');

    const lock = {
      version: 2,
      skills: {
        alpha: {
          source: 'example/skills',
          sourceType: 'github',
          skillPath: '.agents/skills/alpha/SKILL.md',
          computedHash: await computeSkillFolderHash(skillDir),
        },
      },
    };
    writeFileSync(lockPath(), JSON.stringify(lock));
    expect(cli('install', '--frozen-lockfile', '-a', 'universal').exitCode).toBe(0);

    // Discovery treats this directory as an installed dependency at the new tip.
    writeFileSync(join(repo, 'skills-lock.json'), JSON.stringify(lock));
    git('add', 'skills-lock.json');
    git('commit', '-qm', 'track alpha in the source lock');
  };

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

  it('records the commit and restores it after upstream moves on', () => {
    const v1 = publish('v1');
    expect(add().exitCode).toBe(0);
    expect(lockEntry().commit).toBe(v1);
    const before = readFileSync(lockPath(), 'utf-8');

    publish('v2');
    clearInstall();

    const frozen = cli('experimental_install', '--frozen-lockfile');
    expect(frozen.exitCode).toBe(0);
    expect(installedBody()).toContain('v1');
    expect(readFileSync(lockPath(), 'utf-8')).toBe(before);

    // A non-frozen restore also keeps the locked commit, and the lock keeps no SHA as its ref
    clearInstall();
    expect(cli('experimental_install').exitCode).toBe(0);
    expect(installedBody()).toContain('v1');
    expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
  });

  it('moves the commit forward on update', () => {
    publish('v1');
    expect(add().exitCode).toBe(0);
    const v2 = publish('v2');

    expect(cli('update', '-y').exitCode).toBe(0);
    expect(lockEntry().commit).toBe(v2);
    expect(installedBody()).toContain('v2');
  });

  it('restores a prefixed Gitea repository behind a proxy at its locked revision', () => {
    const source = 'https://git.example.test/forge/acme/skills.git';
    env.GIT_CONFIG_VALUE_0 = source;
    const v1 = publish('v1', ['alpha', 'beta']);
    const link = `gitea:${source.slice(0, -4)}`;

    const added = cli('add', link, '--skill', 'alpha', '-a', 'universal', '-y');
    expect(added.exitCode, added.stdout + added.stderr).toBe(0);
    expect(lockEntry()).toMatchObject({
      source,
      sourceUrl: source,
      sourceType: 'git',
      commit: v1,
      skillPath: 'skills/alpha/SKILL.md',
    });
    expect(existsSync(join(project, '.agents', 'skills', 'beta'))).toBe(false);
    const before = readFileSync(lockPath(), 'utf-8');

    publish('v2', ['alpha', 'beta']);
    clearInstall();
    const restored = cli('install', '--frozen-lockfile', '-a', 'universal');
    expect(restored.exitCode, restored.stdout + restored.stderr).toBe(0);
    expect(installedBody()).toContain('v1');
    expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
  });

  it('updates a proxy-hosted Gitea tree install from its complete locked URL', () => {
    env.HOME = join(root, 'home');
    const source = 'https://gitea.example.test/forge/acme/skills.git';
    env.GIT_CONFIG_VALUE_0 = source;
    const globalEntry = () =>
      JSON.parse(
        readFileSync(join(env.HOME!, '.local', 'state', 'skills', '.skill-lock.json'), 'utf-8')
      ).skills.alpha;
    const v1 = publish('v1');
    const added = cli(
      'add',
      `${source.slice(0, -4)}/src/branch/main/skills/alpha`,
      '-g',
      '-a',
      'universal',
      '-y'
    );
    expect(added.exitCode, added.stdout + added.stderr).toBe(0);
    expect(globalEntry()).toMatchObject({ source, sourceUrl: source, ref: 'main', commit: v1 });

    const v2 = publish('v2');
    const updated = cli('update', '-g', '-y');
    expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);
    expect(globalEntry()).toMatchObject({ source, sourceUrl: source, ref: 'main', commit: v2 });
    expect(
      readFileSync(join(env.HOME!, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf-8')
    ).toContain('v2');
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

  it('does not backfill a commit when restore skips the locked skill directory', async () => {
    await installBeforeUpstreamTracksSkill();
    const before = readFileSync(lockPath(), 'utf-8');

    expect(cli('update', '-p', '-y').exitCode).toBe(0);
    expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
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

  it('pins a skill the frozen restore finds through full-depth discovery', () => {
    publish('v1');
    writeFileSync(join(repo, 'SKILL.md'), '---\nname: root-skill\ndescription: Root skill\n---\n');
    writeFileSync(join(repo, 'skills', 'alpha', 'reference.md'), 'Reference content\n');
    git('add', '.');
    git('commit', '-qm', 'publish a distinct root skill and a reference');
    const commit = git('rev-parse', 'HEAD');
    expect(add().exitCode).toBe(0);

    const lock = readLock();
    delete lock.skills.alpha.commit;
    writeFileSync(lockPath(), JSON.stringify(lock));
    expect(cli('install', '-a', 'universal').exitCode).toBe(0);
    expect(lockEntry().commit).toBe(commit);

    // Restore from the lock alone after the upstream tip has moved again.
    publish('v2');
    const clean = join(root, 'clean');
    mkdirSync(clean);
    const pinned = readFileSync(lockPath());
    writeFileSync(join(clean, 'skills-lock.json'), pinned);
    const restore = runCli(['install', '--frozen-lockfile', '-a', 'universal'], clean, env);
    expect(restore.exitCode, restore.stdout + restore.stderr).toBe(0);
    for (const path of ['SKILL.md', 'reference.md']) {
      expect(readFileSync(join(clean, '.agents', 'skills', 'alpha', path))).toEqual(
        readFileSync(join(project, '.agents', 'skills', 'alpha', path))
      );
    }
    expect(readFileSync(join(clean, 'skills-lock.json'))).toEqual(pinned);
  });

  it('only pins paths that remain visible to a frozen restore', async () => {
    await installBeforeUpstreamTracksSkill();
    const before = readFileSync(lockPath(), 'utf-8');

    expect(cli('install', '-a', 'universal').exitCode).toBe(0);
    expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
  });

  it('does not record missing commits with --frozen-lockfile', () => {
    publish('v1');
    expect(add().exitCode).toBe(0);
    const lock = readLock();
    delete lock.skills.alpha.commit;
    const before = JSON.stringify(lock);
    writeFileSync(lockPath(), before);

    expect(cli('install', '--frozen-lockfile', '-a', 'universal').exitCode).toBe(0);
    expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
  });

  it('pins installed skills and preserves other lock fields as written', () => {
    const commit = publish('v1', ['alpha', 'beta']);
    expect(cli('add', SOURCE, '-a', 'universal', '-y').exitCode).toBe(0);
    const before = readLock();
    delete before.skills.alpha.commit;
    delete before.skills.beta.commit;
    before.skills.legacy = {
      sourceType: 'local',
      source: 'D:/shared/skills/legacy',
      computedHash: '',
    };
    writeFileSync(lockPath(), JSON.stringify(before));

    // The legacy local entry cannot be restored here, so the install fails for it alone
    expect(cli('install', '-a', 'universal').exitCode).toBe(1);
    expect(readLock()).toEqual({
      ...before,
      skills: {
        ...before.skills,
        alpha: { ...before.skills.alpha, commit },
        beta: { ...before.skills.beta, commit },
      },
    });
  });

  it('pins an explicitly installed internal skill only while a clean restore can select it', () => {
    publish('v1');
    const skillMd = join(repo, 'skills', 'alpha', 'SKILL.md');
    const internal = readFileSync(skillMd, 'utf8').replace(
      'description: alpha',
      'description: alpha\nmetadata:\n  internal: true'
    );
    writeFileSync(skillMd, internal);
    git('commit', '-qam', 'mark internal');
    const commit = git('rev-parse', 'HEAD');
    expect(add().exitCode).toBe(0);
    const installed = installedBody();
    const lock = readLock();
    delete lock.skills.alpha.commit;
    writeFileSync(lockPath(), JSON.stringify(lock));

    expect(cli('install', '-a', 'universal').exitCode).toBe(0);
    expect(lockEntry().commit).toBe(commit);
    clearInstall();
    expect(cli('experimental_install', '--frozen-lockfile').exitCode).toBe(0);
    expect(installedBody()).toBe(installed);

    writeFileSync(join(repo, 'SKILL.md'), internal + 'different root skill\n');
    git('add', 'SKILL.md');
    git('commit', '-qm', 'add shadowing root skill');
    const before = JSON.stringify(lock);
    writeFileSync(lockPath(), before);
    expect(cli('install', '-a', 'universal').exitCode).toBe(0);
    expect(readFileSync(lockPath(), 'utf8')).toBe(before);
  });

  it('records the commit in the global lock and moves it forward on update', () => {
    env.HOME = join(root, 'home');
    const globalEntry = () =>
      JSON.parse(
        readFileSync(join(env.HOME!, '.local', 'state', 'skills', '.skill-lock.json'), 'utf-8')
      ).skills.alpha;
    const v1 = publish('v1');
    expect(cli('add', SOURCE, '--skill', 'alpha', '-g', '-a', 'universal', '-y').exitCode).toBe(0);
    expect(globalEntry().commit).toBe(v1);

    const v2 = publish('v2');
    expect(cli('update', '-g', '-y').exitCode).toBe(0);
    expect(globalEntry().commit).toBe(v2);
  });

  it.each(['git@github.com:', 'ssh://git@ssh.github.com:443/'])(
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

    it('restores each skill at its own locked commit', () => {
      declare([SOURCE]);
      publish('v1', ['alpha', 'beta']);
      expect(sync('--no-frozen-lockfile').exitCode).toBe(0);
      const alpha = readLock().skills.alpha;
      publish('v2', ['alpha', 'beta']);
      clearInstall();
      expect(sync('--no-frozen-lockfile').exitCode).toBe(0);
      const lock = readLock();
      lock.skills.alpha = alpha;
      writeFileSync(lockPath(), JSON.stringify(lock));

      publish('v3', ['alpha', 'beta']);
      clearInstall();

      expect(sync('--frozen-lockfile').exitCode).toBe(0);
      expect(installedBody('alpha')).toContain('v1');
      expect(installedBody('beta')).toContain('v2');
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
