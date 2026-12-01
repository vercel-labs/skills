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

  it('only pins matching project lock entries and is idempotent', () => {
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

    const pinned = cli('update', '--lockfile-only');
    expect(pinned.exitCode).toBe(0);
    expect(readLock()).toEqual({
      ...beforeLock,
      skills: { ...beforeLock.skills, alpha: { ...beforeLock.skills.alpha, commit: stable } },
    });
    expect(['alpha', 'outdated', 'edited'].map(installedBody)).toEqual(before);
    expect(readFileSync(editedCopy, 'utf-8')).toBe(edit);
    expect(existsSync(skillDir('missing'))).toBe(false);
    const first = readFileSync(lockPath(), 'utf-8');
    expect(cli('update', '--lockfile-only').exitCode).toBe(0);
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
    expect(cli('update', '--lockfile-only', 'alpha').exitCode).toBe(0);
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

    expect(cli('update', '--lockfile-only', 'alpha').exitCode).toBe(0);
    expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
  });

  it('leaves a v1 lock untouched for the regular install migration', () => {
    const original = JSON.stringify({ version: 1, skills: {} });
    writeFileSync(lockPath(), original);

    const result = cli('update', '--lockfile-only');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('expected version 2 for --lockfile-only, found version 1');
    expect(readFileSync(lockPath(), 'utf-8')).toBe(original);
  });

  it('pins only the named skill and preserves other lock fields as written', () => {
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

    const invalid = cli('update', '--lockfile-only', '--sourc=another-repo');
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain('--sourc');
    expect(invalid.stderr).not.toMatch(/\n\s+at /);
    expect(readLock()).toEqual(before);

    expect(cli('update', '--lockfile-only', 'alpha').exitCode).toBe(0);
    expect(readLock()).toEqual({
      ...before,
      skills: { ...before.skills, alpha: { ...before.skills.alpha, commit } },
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

    expect(cli('update', '--lockfile-only', 'alpha').exitCode).toBe(0);
    expect(lockEntry().commit).toBe(commit);
    clearInstall();
    expect(cli('experimental_install', '--frozen-lockfile').exitCode).toBe(0);
    expect(installedBody()).toBe(installed);

    writeFileSync(join(repo, 'SKILL.md'), internal + 'different root skill\n');
    git('add', 'SKILL.md');
    git('commit', '-qm', 'add shadowing root skill');
    const before = JSON.stringify(lock);
    writeFileSync(lockPath(), before);
    expect(cli('update', '--lockfile-only', 'alpha').exitCode).toBe(0);
    expect(readFileSync(lockPath(), 'utf8')).toBe(before);
  });

  it.each([['check'], ['update', '--global'], ['update', '--discover'], ['update', '--prune']])(
    'rejects --lockfile-only with %s %s',
    (...args) => {
      const result = cli(...args.filter(Boolean), '--lockfile-only');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('project updates');
      expect(existsSync(lockPath())).toBe(false);
    }
  );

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
